import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

export type WorkspaceOwner = { instanceId: string; runId: string }
export type WorkspaceLease = {
  readonly id: string
  readonly path: string
  readonly paths: readonly string[]
  release(): void
  quarantine(): void
}

type Roots = string | readonly string[]
type Scope = { roots: string[]; ancestors: string[] }
type Holder = WorkspaceOwner & {
  id: string
  pid: number
  processToken: string
  startedAt: number
  heartbeatAt: number
  state: 'active' | 'quarantined'
}

const processToken = randomUUID()
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

// 逐段记录真实路径和设备/目录身份。不同别名可命中同一目录，原路径被重建时也保留保护。
function resolveScope(input: Roots) {
  const values = typeof input === 'string' ? [input] : input
  if (!values.length) {
    throw Error('缺少写入工作区')
  }
  const roots = new Set<string>()
  const ancestors = new Set<string>()
  const paths = values.map((value) => {
    if (!isAbsolute(value)) {
      throw Error('工作区须为已授权的绝对路径')
    }
    const path = realpathSync.native(value)
    for (let current = path; ; current = dirname(current)) {
      const stat = statSync(current, { bigint: true })
      if (!stat.isDirectory()) {
        throw Error('工作区不是目录')
      }
      const normalized = process.platform === 'win32' ? current.toLowerCase() : current
      const keys = [digest('path:' + normalized)]
      if (stat.ino !== 0n) {
        keys.push(digest('file:' + stat.dev + ':' + stat.ino))
      }
      for (const key of keys) {
        ancestors.add(key)
        if (current === path) {
          roots.add(key)
        }
      }
      if (dirname(current) === current) {
        break
      }
    }
    return path
  })
  return { paths, scope: { roots: [...roots], ancestors: [...ancestors] } }
}

function overlaps(a: Scope, b: Scope) {
  return (
    a.roots.some((key) => b.ancestors.includes(key)) ||
    b.roots.some((key) => a.ancestors.includes(key))
  )
}

export function workspaceOverlaps(left: string, right: string) {
  return overlaps(resolveScope(left).scope, resolveScope(right).scope)
}

function readScope(raw: unknown): Scope {
  if (typeof raw !== 'string') {
    throw Error('工作区占用记录异常')
  }
  const scope = JSON.parse(raw)
  for (const keys of [scope.roots, scope.ancestors]) {
    if (!Array.isArray(keys) || !keys.length || keys.some((key) => !/^[a-f0-9]{64}$/.test(key))) {
      throw Error('工作区占用记录异常')
    }
  }
  if (!scope.roots.every((key: string) => scope.ancestors.includes(key))) {
    throw Error('工作区占用范围不完整')
  }
  return scope
}

function processGone(pid: number) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

// 建表后才原子发布，两个宿主首次启动时不互相覆盖。已有空文件视为损坏。
function initialize(file: string) {
  if (existsSync(file)) {
    return
  }
  const temp = file + '.' + randomUUID()
  closeSync(openSync(temp, 'wx', 0o600))
  try {
    const db = new DatabaseSync(temp)
    try {
      db.exec(`
        CREATE TABLE holders (
          id TEXT PRIMARY KEY, instanceId TEXT NOT NULL, runId TEXT NOT NULL,
          pid INTEGER NOT NULL, processToken TEXT NOT NULL,
          startedAt INTEGER NOT NULL, heartbeatAt INTEGER NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('active','quarantined')), scope TEXT NOT NULL
        ) STRICT;
        PRAGMA user_version=1;
      `)
    } finally {
      db.close()
    }
    try {
      linkSync(temp, file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error
      }
    }
  } finally {
    unlinkSync(temp)
  }
}

// 桌面与独立手机宿主传同一用户私有目录。每次登记/变更都在短事务内完成，
// 不跨 await 持有数据库事务，不依赖本进程常驻。
export function createWorkspaceLock(directory: string) {
  if (!isAbsolute(directory)) {
    throw Error('缺少工作区协调目录')
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = join(realpathSync.native(directory), 'agent-workspaces.sqlite')
  initialize(file)
  const initial = lstatSync(file, { bigint: true })
  function transaction<T>(work: (db: DatabaseSync) => T) {
    const actual = lstatSync(file, { bigint: true })
    if (!actual.isFile() || actual.ino !== initial.ino || actual.dev !== initial.dev) {
      throw Error('工作区协调库已变更')
    }
    const db = new DatabaseSync(file, { timeout: 250 })
    try {
      db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE')
      const version = db.prepare('PRAGMA user_version').get()?.user_version
      if (version !== 1) {
        throw Error('工作区协调库版本不兼容')
      }
      const result = work(db)
      db.exec('COMMIT')
      return result
    } finally {
      // SQLite 关闭连接时自动回滚未提交的事务。
      db.close()
    }
  }

  function claim(input: Roots, expected: ReturnType<typeof resolveScope>, owner?: WorkspaceOwner) {
    const id = randomUUID()
    const acquired = transaction((db) => {
      const rows = db.prepare('SELECT scope FROM holders').all()
      if (rows.some((row) => overlaps(expected.scope, readScope(row.scope)))) {
        return false
      }
      const now = Date.now()
      db.prepare("INSERT INTO holders VALUES(?,?,?,?,?,?,?,'active',?)").run(
        id,
        owner?.instanceId ?? processToken,
        owner?.runId ?? id,
        process.pid,
        processToken,
        now,
        now,
        JSON.stringify(expected.scope)
      )
      return true
    })
    if (!acquired) {
      return
    }
    let active = true
    const timer = setInterval(() => {
      try {
        transaction((db) => {
          db.prepare("UPDATE holders SET heartbeatAt=? WHERE id=? AND state='active'").run(
            Date.now(),
            id
          )
        })
      } catch {
        // 心跳仅供核对。失联或数据库忙不能作为释放依据。
      }
    }, 5000).unref()
    let uncertain = false
    function finish(quarantine: boolean) {
      if (!active || (uncertain && !quarantine)) {
        return
      }
      // 即便隔离落库失败，迟到的 finally 也无权把原占用改成空闲。
      uncertain = quarantine
      clearInterval(timer)
      transaction((db) => {
        const sql = quarantine
          ? "UPDATE holders SET state='quarantined' WHERE id=? AND state='active'"
          : "DELETE FROM holders WHERE id=? AND state='active'"
        if (db.prepare(sql).run(id).changes !== 1) {
          throw Error('工作区占用记录已变更')
        }
      })
      active = false
    }
    // 等待过程中符号链接、挂载或目录身份可能变化，禁止沿用旧授权启动。
    try {
      if (JSON.stringify(resolveScope(input)) !== JSON.stringify(expected)) {
        throw Error('工作区已变更，请重新授权')
      }
    } catch (error) {
      finish(false)
      throw error
    }
    return {
      id,
      path: expected.paths[0],
      paths: expected.paths,
      release: () => finish(false),
      quarantine: () => finish(true),
    } satisfies WorkspaceLease
  }
  return {
    tryAcquire(input: Roots, owner?: WorkspaceOwner): WorkspaceLease | undefined {
      return claim(input, resolveScope(input), owner)
    },
    async acquire(
      input: Roots,
      signal: AbortSignal,
      owner?: WorkspaceOwner
    ): Promise<WorkspaceLease> {
      signal.throwIfAborted()
      const expected = resolveScope(input)
      let wait = 80
      for (;;) {
        signal.throwIfAborted()
        const lease = claim(input, expected, owner)
        if (lease) {
          return lease
        }
        await delay(wait, undefined, { signal })
        wait = Math.min(500, wait * 2)
      }
    },
    holders() {
      return transaction(
        (db) =>
          db
            .prepare(
              'SELECT id,instanceId,runId,pid,processToken,startedAt,heartbeatAt,state FROM holders'
            )
            .all() as Holder[]
      )
    },
    review() {
      return this.holders().filter((row) => row.state === 'quarantined' || processGone(row.pid))
    },
    // 仅供本机人员核实 CLI 和后台写入均已停止后调用。活跃宿主必须先主动隔离。
    confirmStopped(id: string) {
      return transaction((db) => {
        const row = db.prepare('SELECT pid,state FROM holders WHERE id=?').get(id)
        if (!row || (row.state !== 'quarantined' && !processGone(Number(row.pid)))) {
          return false
        }
        return db.prepare('DELETE FROM holders WHERE id=?').run(id).changes === 1
      })
    },
  }
}
