import { LegacyShadow, type ShadowOptions } from './tasks/legacy'
import { TaskStore, type Cipher } from './tasks/store'
import type { Observation } from './tasks/model'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  frame,
  taskID,
  peerID,
  replyText,
  type Item,
  type ResumeTarget,
  type AutoInput,
} from './protocol'
import { needsInput, type Conversation, type Grant } from './conversation'
import { modelQuestion } from './question'
import { protectPending } from './auto-reply'
import { chmodSync } from 'node:fs'

// 旧版仅保存本机 Codex 的线程。新绑定也能标识尚未启动线程的澄清轮次和临时分析。
export type Binding = { device: string; root: string; revision?: number } & (
  ResumeTarget | { local: boolean; dshFingerprint?: string; first: string; resume?: ResumeTarget }
)
function excerpt(text: string) {
  const value = modelQuestion(text)
  return value.length <= 2000 ? value : value.slice(0, 1400) + '\n…（节选）…\n' + value.slice(-550)
}
const fields = z.object({
  id: taskID,
  at: z.number().int().positive(),
  mine: z.boolean(),
  peer: peerID.optional(),
  result: replyText.optional(),
  resultAt: z.number().int().positive().optional(),
})
function validate(item: Item) {
  fields.parse(item)
  if (item.type === 'chat') {
    frame.parse({ type: item.type, project: item.project, id: item.id, text: item.text })
  } else if (item.type === 'task' && item.peer) {
    frame.parse({
      type: item.type,
      project: item.project,
      id: item.id,
      text: item.text,
      replyTo: item.replyTo,
      image: item.image,
    })
  } else {
    throw Error('无效消息')
  }
}
export class History {
  private db: DatabaseSync
  readonly shadow: LegacyShadow
  constructor(
    file: string,
    private vault: () => Cipher,
    options?: ShadowOptions
  ) {
    this.db = new DatabaseSync(file)
    if (file !== ':memory:') {
      chmodSync(file, 0o600)
    }
    this.db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY, room TEXT NOT NULL, id TEXT NOT NULL, body BLOB NOT NULL,
      binding BLOB, origin BLOB, notice TEXT, UNIQUE(room,id)
    );
    CREATE INDEX IF NOT EXISTS timeline ON messages(room,seq);
  `)
    this.shadow = new LegacyShadow(this.db, vault, options)
  }
  incomingStore() {
    return new TaskStore(this.db, this.vault)
  }
  private seal(room: string, id: string, data: unknown) {
    return this.vault().seal(JSON.stringify({ room, id, data }))
  }
  private open<T>(room: string, id: string, raw: unknown): T {
    const envelope = JSON.parse(this.vault().open(Buffer.from(raw as Uint8Array)))
    if (envelope.room !== room || envelope.id !== id) {
      throw Error('历史记录与群不匹配')
    }
    return envelope.data
  }
  write(
    room: string,
    changes: Item[],
    origin?: (item: Item) => string | undefined,
    auto?: Observation,
    selfName?: string
  ) {
    const db = this.db
    const arrivals: { peer: string; key: string; title: string }[] = []
    const put = db.prepare(`INSERT INTO messages(room,id,body,origin) VALUES(?,?,?,?)
    ON CONFLICT(room,id) DO UPDATE SET body=excluded.body`)
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const change of changes) {
        const item = protectPending(change)
        validate(item)
        const old = this.get(room, item.id)
        if (
          old &&
          (old.type !== item.type ||
            old.project !== item.project ||
            old.mine !== item.mine ||
            old.peer !== item.peer ||
            old.text !== item.text ||
            old.at !== item.at ||
            !!old.viaCodex !== !!item.viaCodex ||
            old.workShare !== item.workShare ||
            (old.result && old.result !== item.result) ||
            (old.type === 'task' &&
              item.type === 'task' &&
              (old.image !== item.image || old.replyTo !== item.replyTo)))
        ) {
          throw Error('消息编号或内容冲突')
        }
        const target = item.mine && item.viaCodex ? origin?.(item) : undefined
        // 仅记录首次收信和首次收到的回复。状态更新、历史恢复和重发不重复提醒。
        if (
          item.peer &&
          !item.cancelled &&
          !item.restored &&
          !(item.type === 'task' && item.sample)
        ) {
          if (!item.mine && !old) {
            arrivals.push({
              peer: item.peer,
              key: 'message-' + item.id,
              title:
                item.type === 'chat'
                  ? selfName &&
                    item.text
                      .match(/^\[提醒 ([^\]]+)\](?: |$)/)?.[1]
                      .split('、')
                      .includes(selfName)
                    ? '有人在群里提醒你'
                    : '收到群消息'
                  : item.replyTo
                    ? '收到新的补充或追问'
                    : (item.intent ?? item.hint) === 'chat'
                      ? '收到新私信'
                      : '收到新任务',
            })
          } else if (item.type === 'task' && item.mine && old && !old.result && item.result) {
            arrivals.push({
              peer: item.peer,
              key: 'reply-' + item.id,
              title: needsInput(item.result) ? '需要你补充信息' : '收到新回复',
            })
          }
        }
        const { channel, restored, notification, localOutcome, progress, ...data } = item
        put.run(
          room,
          item.id,
          this.seal(room, item.id, data),
          target ? this.seal(room, item.id, target) : null
        )
        this.shadow.record(room, item, old, auto)
      }
      db.exec('COMMIT')
      return arrivals
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }
  private parse(room: string, row: Record<string, unknown>) {
    const saved = this.open<Item>(room, String(row.id), row.body)
    const item = protectPending(saved)
    if (item !== saved) {
      // 只更新旧记录的密封正文，保留发送顺序、原始来源和消息冲突检查。
      this.db
        .prepare('UPDATE messages SET body=? WHERE room=? AND id=? AND body=?')
        .run(this.seal(room, item.id, item), room, item.id, row.body as Uint8Array)
    }
    if (row.notice) {
      item.notification = row.notice === 'queued' ? 'queued' : 'unavailable'
    }
    return item
  }
  get(room: string, id: string) {
    const row = this.db
      .prepare('SELECT id,body,notice FROM messages WHERE room=? AND id=?')
      .get(room, id)
    return row && this.parse(room, row)
  }
  read(room: string) {
    const result: Item[] = []
    const rows = this.db.prepare('SELECT id,body,notice FROM messages WHERE room=? ORDER BY seq')
    for (const row of rows.iterate(room)) {
      const item = this.parse(room, row)
      if (
        !item.mine &&
        !item.result &&
        (item.accepted || item.automation === 'checking' || item.automation === 'running')
      ) {
        item.accepted = false
        item.automation = 'manual'
        item.autoNote = '上次处理已中断，请核对后手动回复'
      }
      result.push({ ...item, restored: true })
    }
    return result
  }
  bind(room: string, id: string, binding: Binding) {
    this.db
      .prepare('UPDATE messages SET binding=? WHERE room=? AND id=?')
      .run(this.seal(room, id, binding), room, id)
  }
  binding(room: string, id: string) {
    const row = this.db.prepare('SELECT binding FROM messages WHERE room=? AND id=?').get(room, id)
    return row?.binding ? this.open<Binding>(room, id, row.binding) : undefined
  }
  remember(q: AutoInput, grant: Grant, resume?: ResumeTarget) {
    const parent = q.replyTo ? this.binding(q.room, q.replyTo) : undefined
    const first = parent && 'first' in parent ? parent.first : (q.replyTo ?? q.id)
    const { mcp: _tools, ...binding } = grant
    this.bind(q.room, q.id, { ...binding, device: q.device, first, resume })
  }
  private exchange(q: AutoInput, grant: Grant, id: string, b = this.binding(q.room, id)) {
    if (
      !b ||
      b.device !== q.device ||
      b.root !== grant.root ||
      b.revision !== grant.revision ||
      ('local' in b
        ? b.local !== grant.local || b.dshFingerprint !== grant.dshFingerprint
        : !grant.local || grant.dshFingerprint)
    ) {
      return
    }
    const item = this.get(q.room, id)
    const target = 'local' in b ? b.resume : b
    if (
      !item ||
      item.type !== 'task' ||
      item.mine !== !!grant.personal ||
      item.sample ||
      item.cancelled ||
      item.project !== q.project ||
      item.peer !== q.device ||
      !item.result ||
      item.threadId !== target?.threadId
    ) {
      return
    }
    return {
      id,
      first: 'first' in b ? b.first : id,
      target,
      replyTo: item.replyTo,
      image: item.image,
      turn: { question: excerpt(item.text), reply: excerpt(item.result) },
    }
  }
  // 同群私信串行处理。查找原引用与当前消息之间同一问题、同一线程的最新本机绑定。
  // 续接前 app-runner 仍须验证 Codex 末轮，避免把本机手动追加的内容带入私信。
  private latestBetween(
    room: string,
    after: string,
    before: string,
    first: string,
    threadId: string
  ) {
    const recent = this.db.prepare(`
      SELECT id,binding FROM messages
      WHERE room=$room AND binding IS NOT NULL
        AND seq > (SELECT seq FROM messages WHERE room=$room AND id=$after)
        AND seq <= COALESCE(
          (SELECT seq - 1 FROM messages WHERE room=$room AND id=$before),
          (SELECT MAX(seq) FROM messages)
        )
      ORDER BY seq DESC`)
    for (const row of recent.iterate({ room, after, before })) {
      const id = String(row.id)
      const b = this.open<Binding>(room, id, row.binding)
      if ('first' in b && b.first === first && b.resume?.threadId === threadId) {
        return { id, binding: b }
      }
    }
  }
  conversation(q: AutoInput, grant: Grant): Conversation | undefined {
    const context: Conversation = { turns: [] }
    const seen = new Set([q.id])
    let before = q.id
    let id = q.replyTo
    let first: string | undefined
    // 保留原引用及其授权校验。仅正式 Codex 线程补齐中间轮次，最多保留原问题和最近五轮。
    while (id && !seen.has(id)) {
      let entry = this.exchange(q, grant, id)
      if (!entry || (first && entry.first !== first)) {
        return
      }
      first ??= entry.first
      if (grant.local && !grant.dshFingerprint && entry.target && context.turns.length < 5) {
        const newer = this.latestBetween(q.room, id, before, first, entry.target.threadId)
        if (newer) {
          entry = this.exchange(q, grant, newer.id, newer.binding)
          if (!entry || seen.has(entry.id)) {
            return
          }
        }
      }
      if (!context.turns.length) {
        context.resume = entry.target
      } else if (entry.target && entry.target.threadId !== context.resume?.threadId) {
        return
      }
      seen.add(entry.id)
      context.turns.unshift(entry.turn)
      context.image ??= entry.image
      if (entry.id === first) {
        return context
      }
      before = entry.id
      id = context.turns.length === 5 ? first : entry.replyTo
    }
    return undefined
  }
  invalidate(room: string, devices: string[]) {
    if (!devices.length) {
      return
    }
    this.shadow.clear(room, devices)
    const rows = this.db
      .prepare('SELECT id,body FROM messages WHERE room=? AND binding IS NOT NULL')
      .all(room)
    const drop = this.db.prepare('UPDATE messages SET binding=NULL WHERE room=? AND id=?')
    for (const row of rows) {
      const peer = this.parse(room, row).peer
      if (peer && devices.includes(peer)) {
        drop.run(room, row.id)
      }
    }
  }
  takeNotice(room: string, id: string) {
    const row = this.db
      .prepare('SELECT origin FROM messages WHERE room=? AND id=? AND notice IS NULL')
      .get(room, id)
    if (row?.origin) {
      const thread = z.uuid().parse(this.open<string>(room, id, row.origin))
      this.delivery(room, id, 'pending')
      return thread
    }
  }
  delivery(room: string, id: string, state: 'pending' | 'queued' | 'unavailable') {
    this.db
      .prepare('UPDATE messages SET notice=?,origin=NULL WHERE room=? AND id=?')
      .run(state, room, id)
  }
  forget(room: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.shadow.clear(room)
      this.db.prepare('DELETE FROM messages WHERE room=?').run(room)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  close() {
    this.db.close()
  }
}
