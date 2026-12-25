import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { TaskService } from '../tasks/service'
import type { Task } from '../tasks/model'
import type { TaskStore } from '../tasks/store'
import { Broker } from './broker'
import type { Api, Runner } from './contract'
import type { Incoming, PanelState } from './desktop'
import {
  binding,
  identify,
  issue,
  loadPolicy,
  match,
  origin,
  PolicyError,
  portNumber,
  savePolicy,
  unchanged,
  type Caller,
  type Policy,
} from './policy'
import { listenA2A } from './server'

const taskKey = { caller: z.uuid(), id: z.uuid() }
const command = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('status') }),
  z.strictObject({
    op: z.literal('tasks'),
    page: z.number().int().min(1).max(10000000).default(1),
  }),
  z.strictObject({ op: z.literal('detail'), ...taskKey }),
  z.strictObject({ op: z.literal('cancel'), ...taskKey }),
  z.strictObject({ op: z.literal('choose') }),
  z.strictObject({ op: z.literal('start'), port: portNumber, publicOrigin: z.string().max(512) }),
  z.strictObject({ op: z.literal('stop') }),
  z.strictObject({ op: z.literal('check') }),
  z.strictObject({
    op: z.literal('issue'),
    name: z
      .string()
      .trim()
      .min(1)
      .max(48)
      .regex(/^[^\x00-\x1f\x7f]+$/),
    days: z.number().int().min(1).max(90),
  }),
  z.strictObject({ op: z.literal('revoke'), id: z.uuid() }),
])
type Host = {
  store: () => TaskStore
  version: string
  run: Runner
  choose: (replace: boolean) => Promise<string | undefined>
  copy: (token: string) => void
  onRunning: (port?: number) => void
}

export class Registry {
  private store?: TaskStore
  private policy?: Policy
  private server?: Awaited<ReturnType<typeof listenA2A>>
  private broker?: Broker
  private callers = new Map<string, Api>()
  private timer?: NodeJS.Timeout
  private changing = false
  private closed = false
  private problem?: string
  private pendingRevocations = new Set<string>()
  constructor(private host: Host) {}

  get busy() {
    return !!this.broker?.busy
  }
  get running() {
    return !!this.server
  }
  private read() {
    if (!this.policy) {
      this.store = this.host.store()
      this.policy = loadPolicy(this.store)
    }
    return this.policy
  }
  private save(policy: Policy) {
    this.policy = savePolicy(this.store!, policy)
  }
  private state(extra: Partial<PanelState> = {}): PanelState {
    const p = this.policy
    return {
      running: this.running,
      port: p?.port ?? 27884,
      root: p?.workspace?.root,
      publicOrigin: p?.publicOrigin ?? '',
      card: JSON.stringify(this.server?.card, null, 2),
      callers: p?.callers.map(({ id, name, expires }) => ({ id, name, expires })) ?? [],
      error: this.problem,
      ...extra,
    }
  }
  private activate(c: Caller) {
    const p = this.read()
    const folder = p.workspace!
    const broker = this.broker!
    const api = broker.add(
      binding(p, c),
      folder.root,
      () => this.broker === broker && c.expires > Date.now() && unchanged(folder)
    )
    this.callers.set(c.id, api)
  }
  private drop(id: string) {
    this.callers.delete(id)
    this.broker?.remove(id)
  }
  private expire() {
    const p = this.read()
    if (!unchanged(p.workspace!)) {
      this.problem = '只读目录已变化或不可用，服务已停止。请重新选择目录并核对授权。'
      void this.stop()
      return
    }
    for (const c of p.callers) {
      if (c.expires <= Date.now() && this.callers.has(c.id)) {
        this.drop(c.id)
      }
    }
  }
  private async start(port: number, publicOrigin?: string) {
    const p = this.read()
    if (this.pendingRevocations.size) {
      throw new PolicyError('上次撤销未保存，请先重试撤销。')
    }
    if (this.server || !p.workspace || !unchanged(p.workspace)) {
      throw new PolicyError('请先停止旧服务，确认只读目录仍然可用。')
    }
    try {
      const broker = new Broker(this.store!, this.host.run)
      this.broker = broker
      const server = await listenA2A({
        port,
        publicOrigin,
        version: this.host.version,
        authenticate: (token) => {
          if (this.broker !== broker || !this.server) {
            return
          }
          const c = match(this.read(), token)
          return c && this.callers.get(c.id)
        },
      })
      if (this.closed || this.broker !== broker) {
        await server.close()
        throw new PolicyError('应用正在关闭。')
      }
      this.server = server
      await this.probe()
      if (this.closed || this.broker !== broker || !unchanged(p.workspace)) {
        throw new PolicyError('只读工作区已失效，请重新选择。')
      }
      this.save({ ...p, port, publicOrigin })
      for (const c of p.callers) {
        if (c.expires > Date.now()) {
          this.activate(c)
        }
      }
      this.timer = setInterval(() => {
        try {
          this.expire()
        } catch {
          this.problem = '授权复核失败，服务已停止。'
          void this.stop()
        }
      }, 1000).unref()
      this.host.onRunning(port)
    } catch (error) {
      await this.stop()
      if ((error as NodeJS.ErrnoException)?.code === 'EADDRINUSE') {
        throw new PolicyError('端口已被占用，请更换端口后重试。')
      }
      throw error
    }
  }
  private async probe() {
    const server = this.server
    if (!server) {
      throw new PolicyError('服务未开启。')
    }
    try {
      // 仅自检本机，无凭据，不访问用户填写的站点，不跟随重定向。
      const res = await fetch('http://127.0.0.1:' + server.port + '/.well-known/agent-card.json', {
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
        headers: { connection: 'close' },
      })
      if (
        res.ok &&
        JSON.stringify(await res.json()) === JSON.stringify(server.card) &&
        this.server === server
      ) {
        return
      }
    } catch {
      // 自检失败不返回内部网络错误。
    }
    throw new PolicyError('本机监听自检失败，请核对端口。')
  }
  private async stop() {
    clearInterval(this.timer)
    const current = this.server
    this.server = undefined
    this.callers.clear()
    try {
      this.broker?.close()
    } finally {
      this.broker = undefined
      await current?.close()
      try {
        this.host.onRunning()
      } catch {
        // 托盘可能正在销毁，不能因此漏关监听。
      }
    }
  }
  close() {
    this.closed = true
    return this.stop()
  }

  // 本机所有者可在停服后回看该目录的记录，不创建执行器、不触发恢复。
  private reader(c: Caller) {
    const p = this.read()
    return new TaskService(this.store!, binding(p, c), () => !this.closed && this.policy === p)
  }
  private row(c: Caller, reader: TaskService, task: Task, details = false): Incoming {
    const row: Incoming = {
      caller: c.id,
      name: c.name,
      id: task.id,
      state: task.state,
      updatedAt: task.updatedAt,
      preview: details ? '' : reader.preview(task.id, 120),
      pending: task.cancelRequested,
    }
    if (details) {
      const { messages, events } = reader.history(task.id, false)
      const clarifications = new Map(
        events.filter((e) => e.state === 'INPUT_REQUIRED').map((e) => [e.messageId, e])
      )
      row.history = []
      for (const msg of messages) {
        row.history.push({ role: 'user', text: msg.text, messageId: msg.messageId })
        const reply = clarifications.get(msg.messageId)
        if (reply?.statusText) {
          row.history.push({
            role: 'agent',
            text: reply.statusText,
            messageId: String(reply.revision),
          })
        }
      }
      row.result =
        task.artifact?.text ?? (task.state !== 'INPUT_REQUIRED' ? task.statusText : undefined)
    }
    return row
  }
  private tasks(page = 1) {
    const authors = new Map(
      this.read().callers.map((c) => {
        const reader = this.reader(c)
        return [reader.scope, { reader, c }] as const
      })
    )
    if (!authors.size) {
      return { tasks: [], more: false }
    }
    // 只对当前工作区仍在本机授权表中的作用域分页，绝不混入群私信。
    const marks = Array.from(authors, () => '?').join(',')
    const rows = this.store!.db.prepare(
      `SELECT scope,id FROM cw_tasks WHERE scope IN (${marks}) ORDER BY updated DESC,id DESC LIMIT 31 OFFSET ?`
    ).all(...authors.keys(), (page - 1) * 30)
    const tasks = rows.slice(0, 30).map((row) => {
      const { reader, c } = authors.get(String(row.scope))!
      return this.row(c, reader, reader.get(String(row.id), false))
    })
    return { tasks, more: rows.length > 30 }
  }
  async call(input: unknown): Promise<PanelState> {
    const parsed = command.safeParse(input)
    if (!parsed.success || this.closed) {
      return this.state({ error: '请检查端口（1024–65535）、调用者名称和有效期。' })
    }
    const action = parsed.data
    const write = !['status', 'tasks', 'detail'].includes(action.op)
    if (write && this.changing) {
      return this.state({ error: '正在处理上一项设置，请稍后再试。' })
    }
    if (write) {
      this.changing = true
    }
    try {
      const p = this.read()
      switch (action.op) {
        case 'status':
          return this.state()
        case 'tasks':
          return this.state(this.tasks(action.page))
        case 'detail': {
          const c = p.callers.find((item) => item.id === action.caller)
          if (!c) {
            throw new PolicyError('调用者已撤销。')
          }
          const reader = this.reader(c)
          return this.state({ detail: this.row(c, reader, reader.get(action.id), true) })
        }
        case 'cancel': {
          const api = this.callers.get(action.caller)
          if (!api?.valid()) {
            throw new PolicyError('请先启动服务并确认调用者授权有效。')
          }
          try {
            await api.cancel(action.id)
          } catch {
            throw new PolicyError('任务已结束或尚未确认停止，请刷新查看。')
          }
          return this.state({ ...this.tasks(), note: '已确认取消。' })
        }
        case 'choose': {
          if (this.server) {
            throw new PolicyError('请先停止服务。')
          }
          const path = await this.host.choose(!!p.callers.length)
          if (!path || this.closed) {
            return this.state()
          }
          const workspace = identify(path)
          if (
            !p.workspace ||
            p.workspace.root !== workspace.root ||
            p.workspace.fingerprint !== workspace.fingerprint
          ) {
            this.save({ ...p, workspace, service: randomUUID(), callers: [] })
            this.pendingRevocations.clear()
          }
          this.problem = undefined
          break
        }
        case 'start':
          this.problem = undefined
          await this.start(action.port, origin(action.publicOrigin))
          return this.state({ note: '本机监听自检通过。' })
        case 'stop':
          await this.stop()
          break
        case 'check':
          await this.probe()
          return this.state({ note: '本机监听和公开卡片检查通过。' })
        case 'issue': {
          if (!this.server || !p.workspace || !unchanged(p.workspace)) {
            throw new PolicyError('请先开启服务。')
          }
          const { entry, token } = issue(p, action.name, action.days)
          this.save({ ...p, callers: [...p.callers, entry] })
          try {
            this.activate(entry)
            this.host.copy(token)
          } catch {
            this.drop(entry.id)
            this.save(p)
            throw new PolicyError('凭据签发失败，请重试。')
          }
          return this.state({
            note: 'Bearer 令牌已复制到剪贴板，仅可获取这一次，请妥善交给该调用者。',
          })
        }
        case 'revoke': {
          this.drop(action.id)
          try {
            this.save({ ...p, callers: p.callers.filter((c) => c.id !== action.id) })
          } catch {
            this.pendingRevocations.add(action.id)
            this.problem = '撤销未保存，服务已停止。请检查本机存储并重试撤销，重启前务必核对授权。'
            await this.stop()
            return this.state()
          }
          if (this.pendingRevocations.delete(action.id) && this.pendingRevocations.size === 0) {
            this.problem = undefined
          }
          return this.state({ note: '已撤销凭据并停止该调用者的任务。' })
        }
      }
      return this.state()
    } catch (error) {
      if (write && !(error instanceof PolicyError)) {
        await this.stop()
      }
      return this.state({
        error:
          error instanceof PolicyError
            ? error.message
            : '操作未完成，请检查本机加密存储及服务状态。',
      })
    } finally {
      if (write) {
        this.changing = false
      }
    }
  }
}
