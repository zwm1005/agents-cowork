import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { migrate } from './migrations'
import {
  check,
  scopeSchema,
  type Scope,
  type Task,
  type TaskEvent,
  type Operation,
  type Message,
  type Artifact,
} from './model'

export type Cipher = { seal: (s: string) => Buffer; open: (b: Buffer) => string }
type Row = Record<string, unknown>
const tables = [
  'cw_events',
  'cw_artifacts',
  'cw_legacy_links',
  'cw_operations',
  'cw_messages',
  'cw_tasks',
  'cw_contexts',
  'cw_profiles',
]

export class TaskStore {
  private readonly secret: Buffer
  constructor(
    readonly db: DatabaseSync,
    private vault: () => Cipher
  ) {
    this.secret = this.atomic(() => {
      migrate(db)
      const found = db.prepare("SELECT value FROM cw_meta WHERE name='key'").get()
      if (found) {
        const key = this.open<string>('cw_meta', '', 'key', found.value)
        check(/^[a-f0-9]{64}$/.test(key), '无效任务密钥')
        return Buffer.from(key, 'hex')
      }
      check(!db.prepare('SELECT 1 FROM cw_profiles LIMIT 1').get(), '任务密钥丢失')
      const key = randomBytes(32)
      db.prepare("INSERT INTO cw_meta VALUES('key',?)").run(
        this.seal('cw_meta', '', 'key', key.toString('hex'))
      )
      return key
    })
  }
  // History.write 已经持有事务。影子记录失败只撤销对应保存点。
  atomic<T>(fn: () => T): T {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT cw_write' : 'BEGIN IMMEDIATE')
    try {
      const value = fn()
      this.db.exec(nested ? 'RELEASE cw_write' : 'COMMIT')
      return value
    } catch (error) {
      if (this.db.isTransaction) {
        this.db.exec(nested ? 'ROLLBACK TO cw_write; RELEASE cw_write' : 'ROLLBACK')
      }
      throw error
    }
  }
  hash(...args: unknown[]) {
    return createHmac('sha256', this.secret).update(JSON.stringify(args)).digest('hex')
  }
  seal(table: string, scope: string, key: string, data: unknown) {
    return this.vault().seal(JSON.stringify({ table, scope, key, data }))
  }
  open<T>(table: string, scope: string, key: string, raw: unknown): T {
    const value = JSON.parse(this.vault().open(Buffer.from(raw as Uint8Array)))
    check(
      value.table === table && value.scope === scope && value.key === key,
      '任务记录与作用域不符'
    )
    return value.data
  }
  profile(input: Scope) {
    const scope = scopeSchema.parse(input)
    const index = this.hash('scope', scope)
    const found = this.db.prepare('SELECT scope FROM cw_profiles WHERE scope=?').get(index)
    if (!found) {
      const legacy = scope.source !== 'incoming'
      this.db
        .prepare('INSERT OR IGNORE INTO cw_profiles VALUES(?,?,?,?)')
        .run(
          index,
          legacy ? this.hash('room', scope.service) : null,
          legacy ? this.hash('peer', scope.principal) : null,
          this.seal('cw_profiles', index, index, scope)
        )
    }
    return index
  }
  remove(scope: string) {
    for (const table of tables) {
      this.db.prepare('DELETE FROM ' + table + ' WHERE scope=?').run(scope)
    }
  }
  get(scope: string, id: string, includeArtifacts = true) {
    const row = this.db.prepare('SELECT * FROM cw_tasks WHERE scope=? AND id=?').get(scope, id)
    return row && this.task(scope, row, includeArtifacts)
  }
  task(scope: string, row: Row, includeArtifacts = true): Task {
    const t = this.open<Task>('cw_tasks', scope, String(row.id), row.body)
    check(
      t.id === row.id &&
        t.state === row.state &&
        t.contextId === row.context &&
        t.workItemId === row.work_item &&
        t.revision === row.revision &&
        t.updatedAt === row.updated,
      '任务索引不匹配'
    )
    if (!includeArtifacts) {
      delete t.artifact
    } else if (t.artifact) {
      const a = this.db
        .prepare('SELECT body FROM cw_artifacts WHERE scope=? AND task=? AND id=?')
        .get(scope, t.id, t.artifact.id)
      t.artifact = this.open<Artifact>('cw_artifacts', scope, t.id + '/' + t.artifact.id, a?.body)
    }
    return t
  }
  save(scope: string, t: Task) {
    const artifact = t.artifact
    const body = this.seal('cw_tasks', scope, t.id, {
      ...t,
      artifact: artifact && { id: artifact.id },
    })
    if (t.revision === 1) {
      this.db
        .prepare('INSERT INTO cw_tasks VALUES(?,?,?,?,?,?,?,?)')
        .run(scope, t.id, t.contextId, t.workItemId, 1, t.updatedAt, t.state, body)
    } else {
      const result = this.db
        .prepare(
          'UPDATE cw_tasks SET revision=?,updated=?,state=?,body=? WHERE scope=? AND id=? AND revision=?'
        )
        .run(t.revision, t.updatedAt, t.state, body, scope, t.id, t.revision - 1)
      check(result.changes === 1)
    }
    if (artifact) {
      this.db
        .prepare('INSERT INTO cw_artifacts VALUES(?,?,?,?)')
        .run(
          scope,
          t.id,
          artifact.id,
          this.seal('cw_artifacts', scope, t.id + '/' + artifact.id, artifact)
        )
    }
    const { id, contextId, workItemId, referenceTaskIds, artifact: _, ...status } = t
    const event: TaskEvent = { ...status, artifactId: artifact?.id }
    this.db
      .prepare('INSERT INTO cw_events VALUES(?,?,?,?)')
      .run(scope, id, t.revision, this.seal('cw_events', scope, id + '/' + t.revision, event))
  }
  record(scope: string, t: Task, m: Message, digest: string) {
    const id = this.hash('message', scope, m.messageId)
    this.db
      .prepare('INSERT INTO cw_messages VALUES(?,?,?,?,?,?)')
      .run(scope, id, t.id, digest, t.revision, this.seal('cw_messages', scope, id, m))
    this.delivery(scope, m.messageId, 'received', t.id)
  }
  operation(scope: string, messageId: string) {
    const row = this.db
      .prepare('SELECT id,body FROM cw_operations WHERE scope=? AND message=?')
      .get(scope, this.hash('message', scope, messageId))
    return row && this.open<Operation>('cw_operations', scope, String(row.id), row.body)
  }
  delivery(
    scope: string,
    messageId: string,
    delivery: Operation['delivery'],
    taskId?: string,
    reply?: Operation['reply']
  ) {
    const previous = this.operation(scope, messageId)
    if (
      previous &&
      (previous.delivery === delivery ||
        ['replied', 'confirmed', 'cancelled'].includes(previous.delivery))
    ) {
      return previous
    }
    const id = previous?.id ?? randomUUID()
    const op: Operation = {
      id,
      messageId,
      taskId: previous?.taskId ?? taskId,
      delivery,
      ...(reply ? { reply } : {}),
      updatedAt: Date.now(),
    }
    this.db
      .prepare(
        `INSERT INTO cw_operations VALUES(?,?,?,?)
      ON CONFLICT(scope,id) DO UPDATE SET body=excluded.body`
      )
      .run(
        scope,
        id,
        this.hash('message', scope, messageId),
        this.seal('cw_operations', scope, id, op)
      )
    return op
  }
}
