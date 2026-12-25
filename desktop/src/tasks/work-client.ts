import { services } from '../services'
import { Activity, pulse, type Pulse } from './activity'
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, existsSync } from 'node:fs'
import { z } from 'zod'
import type { Cipher } from './store'
import type { Item, SavedRoom } from '../protocol'
import { canMove, transitions, type State } from './model'
import type { Infer } from '../app-runner'
import type { AnalyzeOnly } from '../agents/readonly-host'
import { taskID } from '../protocol'
import { digest, memberCredential } from './work-access'
import { designated, workRequest } from './intake'

const command = z
  .object({
    op: z.enum([
      'activity',
      'list',
      'detail',
      'cards',
      'read',
      'follow',
      'policy',
      'create',
      'direct',
      'assign',
      'cancel',
      'claim',
      'stop',
      'say',
      'ask',
      'answer',
      'decline',
      'progress',
      'fail',
      'finish',
      'approve',
      'archive',
      'restore',
      'reopen',
    ]),
  })
  .passthrough()
type Command = z.infer<typeof command>
type Access = { base: string; token: string }
type Answer = Record<string, unknown>
type Active = { room: string; id: string; run: string; abort: AbortController }
class Refused extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
  }
}
// 公开任务使用独立的来源号，避免私信状态归档和公开任务互相影响。
function directSource(room: SavedRoom, id: string) {
  return digest('work-direct-v1:' + room.id + ':' + id).slice(0, 32)
}

function directCommand(room: SavedRoom, m: Item, auto: boolean): Command {
  if (
    !m.mine ||
    (m.workShare !== 'auto' && m.workShare !== 'manual') ||
    !designated(m) ||
    !room.directory.entries.some((e) => e.device === m.peer && e.device !== room.self)
  ) {
    throw Error('只能公开本人指定负责人的新排查任务')
  }
  const source = directSource(room, m.id)
  return {
    op: 'direct',
    source,
    key: auto ? source : digest('manual:' + source).slice(0, 32),
    text: m.text.trim(),
    lead: m.peer,
    auto,
  }
}

export class WorkClient {
  private closed = false
  private db?: DatabaseSync
  private members = new Map<string, Access & { device: string; signature: string }>()
  private flushing = new Map<string, Promise<void>>()
  private results = new Map<string, Answer | Error>()
  private active = new Map<string, Active>()
  private errors = new Map<string, string>()
  private manualOnly = new Set<string>()
  constructor(
    private file: string,
    private vault: () => Cipher,
    private owner: (room: SavedRoom) => Access | undefined,
    private selected: (room: SavedRoom) => boolean,
    private infer: Infer,
    private request = fetch,
    private memberBase = services.tasks,
    private analyzeOnly?: AnalyzeOnly
  ) {}
  private storage() {
    if (!this.db) {
      const db = new DatabaseSync(this.file)
      chmodSync(this.file, 0o600)
      db.exec(`PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS agent(room TEXT PRIMARY KEY,body BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS pending(seq INTEGER PRIMARY KEY,room TEXT,key TEXT UNIQUE,body BLOB NOT NULL);
        CREATE INDEX IF NOT EXISTS pending_queue ON pending(room,seq);`)
      this.db = db
    }
    return this.db
  }
  private seal(room: SavedRoom, key: string, value: unknown) {
    return this.vault().seal(JSON.stringify({ room: room.id, device: room.self, key, value }))
  }
  private open(room: SavedRoom, key: string, body: unknown) {
    const v = JSON.parse(this.vault().open(Buffer.from(body as Uint8Array)))
    if (v.room !== room.id || v.device !== room.self || v.key !== key) {
      throw Error('任务记录与本群身份不符')
    }
    return v.value
  }
  private access(room: SavedRoom) {
    const access = this.owner(room)
    if (access) {
      return access
    }
    const member = this.members.get(room.id)
    if (member && member.device === room.self && member.signature === room.directory.signature) {
      return member
    }
  }
  private async connect(room: SavedRoom) {
    if (!this.memberBase) {
      throw Error('未配置群任务服务')
    }
    const access = { base: this.memberBase, token: await memberCredential(room) }
    const result = await this.post(room, access)
    if (this.closed || !this.selected(room) || result.ok !== true) {
      throw Error('群任务中心未连接')
    }
    this.members.set(room.id, {
      ...access,
      device: room.self,
      signature: room.directory.signature,
    })
    return access
  }
  private async post(room: SavedRoom, access: Access, cmd?: Command): Promise<Answer> {
    const res = await this.request(access.base + 'api/' + (cmd ? 'device' : 'connect'), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8500),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + access.token },
      body: JSON.stringify(
        cmd ? { room: room.id, device: room.self, command: cmd } : { room: digest(room.id) }
      ),
    })
    const data = await res.json().catch(() => null)
    if (!res.ok) {
      if ([400, 401, 403, 404, 409, 413, 415].includes(res.status)) {
        throw new Refused(
          res.status,
          typeof data?.error === 'string' ? data.error : '任务请求被拒绝'
        )
      }
      throw Error('群任务服务暂不可用')
    }
    if (!data || typeof data !== 'object' || 'token' in data) {
      throw Error('任务中心返回异常')
    }
    return data
  }
  private queue(room: SavedRoom, cmd: Command) {
    const key = taskID.parse(cmd.key)
    const db = this.storage()
    const prior = db.prepare('SELECT body FROM pending WHERE key=?').get(key)
    if (prior) {
      if (JSON.stringify(this.open(room, key, prior.body)) !== JSON.stringify(cmd)) {
        throw Error('任务操作编号冲突')
      }
      return
    }
    if (Number(db.prepare('SELECT count(*) n FROM pending WHERE room=?').get(room.id)?.n) >= 500) {
      throw Error('待同步任务过多，请先恢复连接')
    }
    db.prepare('INSERT INTO pending(room,key,body) VALUES(?,?,?)').run(
      room.id,
      key,
      this.seal(room, key, cmd)
    )
  }
  // 只在本人发出新消息时调用。历史、接收端、私信和追问均不能触发补建。
  capture(room: SavedRoom, m: Item) {
    if (!m.mine || m.fromMobile || m.restored || m.cancelled) {
      return
    }
    try {
      if (m.type === 'task') {
        if (m.workShare !== 'auto' || !designated(m)) {
          return
        }
        this.queue(room, directCommand(room, m, true))
      } else {
        if (!workRequest(m.text) || this.manualOnly.has(room.id) || !this.access(room)) {
          return
        }
        this.queue(room, { op: 'create', key: m.id, source: m.id, text: m.text, auto: true })
      }
      void this.flush(room)
    } catch {
      this.errors.set(room.id, '自动建单待核实，可从原消息手动建单')
    }
  }
  private async drain(room: SavedRoom) {
    while (this.db && this.selected(room)) {
      const row = this.db
        .prepare('SELECT * FROM pending WHERE room=? ORDER BY seq LIMIT 1')
        .get(room.id)
      if (!row) {
        return
      }
      const access = this.access(room)
      if (!access) {
        return
      }
      const key = String(row.key)
      const cmd = command.parse(this.open(room, key, row.body))
      let result: Answer | Error
      try {
        result = await this.post(room, access, cmd)
        if (cmd.op === 'direct' && result.skipped) {
          this.errors.set(room.id, '建单方式已变更，可从原消息手动公开派单')
        }
      } catch (e) {
        if (!(e instanceof Refused)) {
          return
        }
        if (e.status === 401) {
          this.forget(room.id)
          this.results.set(key, e)
          return
        }
        result = e
        this.errors.set(room.id, e.message)
      }
      if (!this.db) {
        return
      }
      this.db.prepare('DELETE FROM pending WHERE key=? AND room=?').run(key, room.id)
      if (this.results.size >= 64) {
        this.results.clear()
      }
      this.results.set(key, result)
    }
  }
  private flush(room: SavedRoom) {
    let current = this.flushing.get(room.id)
    if (!current) {
      current = this.drain(room)
        .catch(() => {
          this.errors.set(room.id, '任务暂存异常，请检查本机存储')
        })
        .finally(() => this.flushing.delete(room.id))
      this.flushing.set(room.id, current)
    }
    return current
  }
  async call(
    room: SavedRoom,
    value: unknown,
    get: (id: string) => Item | undefined
  ): Promise<Answer> {
    const op = z.object({ op: z.string() }).parse(value).op
    if (op === 'abort') {
      this.stop(room.id, taskID.parse((value as { id: string }).id))
      return { ok: true }
    }
    if (op === 'reportAgent') {
      const input = z
        .strictObject({ op: z.literal('reportAgent'), id: taskID, progress: pulse })
        .parse(value)
      const item = get(input.id)
      if (item?.accepted && (!item.result || input.progress.phase === 'replied')) {
        this.directActivity(room, item)?.(input.progress)
      }
      return { ok: true }
    }
    let access = this.access(room)
    if (!access && op === 'cards') {
      if (room.ownerKey || !this.memberBase) {
        return { connected: false, unavailable: true, warning: '本群尚未接入任务中心' }
      }
      try {
        access = await this.connect(room)
      } catch (e) {
        if (!(e instanceof Refused)) {
          throw e
        }
        if (e.status === 401) {
          this.forget(room.id)
        }
        return { connected: false, unavailable: e.status === 403, warning: e.message }
      }
    }
    if (!access) {
      throw Error('群任务中心未连接')
    }
    if (op === 'analyze') {
      const input = z
        .strictObject({ op: z.literal('analyze'), id: taskID, run: taskID })
        .parse(value)
      return this.analyze(room, access, input.id, input.run)
    }
    let cmd = command.parse(value)
    const aliases = new Map<string, string>()
    if (cmd.op === 'activity') {
      throw Error('仅执行端可上报任务进度')
    }
    if (cmd.op === 'cards' && 'directSources' in cmd) {
      const sources = z.array(taskID).max(120).parse(cmd.sources)
      const ids = z
        .array(taskID)
        .max(120 - sources.length)
        .parse(cmd.directSources)
      for (const id of ids) {
        aliases.set(directSource(room, id), id)
      }
      cmd = { op: 'cards', sources: [...sources, ...aliases.keys()] }
    }
    if (cmd.op === 'direct') {
      const m = get(taskID.parse(cmd.source))
      if (!m) {
        throw Error('没有找到原消息')
      }
      cmd = directCommand(room, m, false)
    }
    if (cmd.op === 'create' && cmd.source !== null) {
      const m = get(taskID.parse(cmd.source))
      if (!m?.mine || m.type !== 'chat' || m.text.trim() !== cmd.text) {
        throw Error('只能关联本人的公开群消息')
      }
    }
    if (['list', 'detail', 'cards', 'read', 'follow', 'policy'].includes(cmd.op)) {
      if (op === 'cards') {
        // 群主和已通过身份校验的成员重启后都可继续补发离线队列。
        if (!this.db && existsSync(this.file)) {
          this.storage()
        }
        await this.flush(room)
      }
      try {
        const result = await this.post(room, access, cmd)
        if (!this.selected(room)) {
          throw Error('群已断开')
        }
        if (op === 'cards') {
          if (aliases.size && Array.isArray(result.cards)) {
            for (const card of result.cards) {
              if (card && aliases.has(card.source)) {
                card.source = aliases.get(card.source)
              }
            }
          }
          if (result.mode === 'auto') {
            this.manualOnly.delete(room.id)
          } else {
            this.manualOnly.add(room.id)
          }
          const pending =
            this.db?.prepare('SELECT count(*) n FROM pending WHERE room=?').get(room.id)?.n ?? 0
          const warning = this.errors.get(room.id)
          this.errors.delete(room.id)
          return { ...result, connected: true, pending, warning }
        }
        return result
      } catch (e) {
        if (e instanceof Refused && e.status === 401) {
          this.stop(room.id)
          this.manualOnly.add(room.id)
          if (!this.owner(room)) {
            // 停用权限时清除待发操作，恢复后不再补发。
            this.forget(room.id)
          }
          if (op === 'cards') {
            return { connected: false, warning: e.message }
          }
        }
        throw e
      }
    }
    if (cmd.op === 'stop' && this.active.get(room.id)?.id === cmd.id) {
      throw Error('请先停止本机分析')
    }
    this.queue(room, cmd)
    await this.flush(room)
    const result = this.results.get(String(cmd.key))
    this.results.delete(String(cmd.key))
    if (result instanceof Error) {
      throw result
    }
    return result ?? { queued: true }
  }
  // 进度只保留最新一次，不写离线队列。发往看板前必须确认公开任务和本机的执行编号。
  private stream(room: SavedRoom, bind: (access: Access) => Promise<string | undefined>) {
    let latest: Pulse | undefined
    let sending = false
    let run: string | undefined
    let unavailable = false
    const flush = async () => {
      sending = true
      let retry = true
      try {
        while (latest && !this.closed && this.selected(room)) {
          const access = this.access(room) ?? (!room.ownerKey && (await this.connect(room)))
          if (!access || this.closed) {
            return
          }
          run ??= await bind(access)
          if (!run) {
            // 群主端可能还没收到发起人的建单请求，下次心跳可重新绑定。
            return
          }
          if (this.closed || !this.selected(room) || this.access(room)?.token !== access.token) {
            return
          }
          const progress = latest
          latest = undefined
          try {
            await this.post(room, access, { op: 'activity', run, progress })
          } catch (error) {
            if (error instanceof Refused || !retry) {
              throw error
            }
            // 单次重试只保留最新状态，网络故障不积压过期心跳。
            retry = false
            latest ??= progress
            await new Promise((resolve) => setTimeout(resolve, 1000))
          }
        }
      } catch (e) {
        if (e instanceof Refused) {
          unavailable = true
        }
      } finally {
        sending = false
      }
    }
    return (progress: Pulse) => {
      if (!unavailable) {
        latest = progress
        if (!sending) {
          void flush()
        }
      }
    }
  }
  directActivity(room: SavedRoom, item: Item) {
    if (item.mine || item.type !== 'task' || !item.publicTask || !designated(item)) {
      return undefined
    }
    const source = directSource(room, item.id)
    return this.stream(room, async (access) => {
      // 仅新版本明确标记的公开任务可查询。再校验发起人、本人、轮次和来源，绝不上传消息正文。
      for (const delay of [0, 2000]) {
        if (delay) {
          await new Promise((resolve) => setTimeout(resolve, delay))
        }
        if (this.closed || !this.selected(room)) {
          return
        }
        const result = await this.post(room, access, { op: 'cards', sources: [source] })
        if (!Array.isArray(result.cards)) {
          return
        }
        const match = result.cards.find(
          (c) => c.source === source && c.author === item.peer && c.round === 1 && !c.archived
        )
        const run = match?.runs?.find(
          (r: { device: string; lead: number }) => r.device === room.self && r.lead === 1
        )
        if (run) {
          return taskID.parse(run.id)
        }
      }
    })
  }
  private async analyze(room: SavedRoom, access: Access, id: string, run: string): Promise<Answer> {
    if (this.active.has(room.id)) {
      throw Error('本群已有任务正在分析')
    }
    const abort = new AbortController()
    this.active.set(room.id, { room: room.id, id, run, abort })
    const verify = async () => {
      const result = await this.post(room, access, { op: 'detail', id, before: 0 })
      const info = z
        .object({
          item: z.object({
            title: z.string(),
            round: z.number(),
            runs: z.array(
              z.object({ id: taskID, device: z.string(), state: z.string(), version: z.number() })
            ),
          }),
          events: z.array(z.object({ kind: z.string(), round: z.number(), body: z.string() })),
        })
        .parse(result)
      const r = info.item.runs.find(
        (r) => r.id === run && r.device === room.self && r.state === 'WORKING'
      )
      if (!r || !this.selected(room) || !Object.hasOwn(transitions, r.state)) {
        throw Error('执行已结束或授权已变化')
      }
      return { ...info, version: r.version, state: r.state as State }
    }
    let timer: ReturnType<typeof setInterval> | undefined
    const activity = new Activity(this.stream(room, async () => run))
    try {
      const data = await verify()
      activity.update('starting')
      let checking = false
      timer = setInterval(async () => {
        if (checking) {
          return
        }
        checking = true
        try {
          if ((await verify()).version !== data.version) {
            abort.abort()
          }
        } catch {
          abort.abort()
        } finally {
          checking = false
        }
      }, 6000)
      // 只使用当前任务的公开文字，禁止进入有工具、项目目录或写权限的本机任务路径。
      const context = data.events.filter((e) =>
        ['create', 'reopen', 'answer', 'ask', 'say', 'approve'].includes(e.kind)
      )
      const message =
        data.item.title +
        '\n' +
        context
          .map((e) => '第' + e.round + '轮 ' + e.body)
          .join('\n')
          .slice(-8000)
      const result = this.analyzeOnly
        ? await this.analyzeOnly(
            { entry: 'board', principal: room.self, scopeId: room.id, grantRevision: data.version },
            { purpose: 'boardDraft', requestId: run + '.' + data.version, text: message },
            abort.signal,
            () => !this.closed && this.selected(room),
            activity.update
          )
        : await this.infer(
            'work',
            { message, snippets: [] },
            abort.signal,
            undefined,
            activity.update
          )
      abort.signal.throwIfAborted()
      if (!('summary' in result) || (await verify()).version !== data.version) {
        throw Error('任务状态已变化，请重新核对')
      }
      abort.signal.throwIfAborted()
      const state: State =
        result.outcome === 'clarify'
          ? 'INPUT_REQUIRED'
          : result.outcome === 'completed'
            ? 'COMPLETED'
            : 'FAILED'
      if (!canMove(data.state, state)) {
        throw Error('执行状态不匹配')
      }
      activity.finish('draft')
      return { summary: result.summary, outcome: result.outcome }
    } finally {
      activity.finish(abort.signal.aborted ? 'stopped' : 'failed')
      clearInterval(timer)
      if (this.active.get(room.id)?.abort === abort) {
        this.active.delete(room.id)
      }
    }
  }
  get busy() {
    return this.active.size > 0 || this.flushing.size > 0
  }
  stop(room?: string, id?: string) {
    for (const active of this.active.values()) {
      if ((!room || room === active.room) && (!id || id === active.id)) {
        active.abort.abort()
      }
    }
  }
  disconnect(room: string) {
    this.stop(room)
    this.members.delete(room)
  }
  forget(room: string) {
    this.disconnect(room)
    if (this.db || existsSync(this.file)) {
      const db = this.storage()
      db.prepare('DELETE FROM pending WHERE room=?').run(room)
      db.prepare('DELETE FROM agent WHERE room=?').run(room)
    }
    this.errors.delete(room)
    this.manualOnly.delete(room)
  }
  close() {
    this.closed = true
    this.stop()
    this.members.clear()
    this.db?.close()
    this.db = undefined
  }
}
