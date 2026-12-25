import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { desktopIds, type Desktop } from './catalog'
import type { ForumStore } from './store'
import type { Forum } from './service'
import { safeAutoReply } from '../auto-reply'
import { AnalysisError } from '../auto-errors'

const client = z.string().regex(/^[0-9a-f]{32}$/)
const id = z.uuid()
const agent = z.strictObject({ device: z.string().regex(/^[A-F0-9]{8}$/), ref: client })
const receiver = { client, desk: z.enum(desktopIds), key: id }
const text = z.string().trim().min(1)
const message = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('hello'), ...receiver }),
  z.strictObject({ action: z.literal('wait'), ...receiver, round: id.optional() }),
  z.strictObject({ action: z.literal('endWait'), ...receiver, round: id }),
  z.strictObject({ action: z.literal('return'), ...receiver, job: id, text: text.max(6000) }),
  z.strictObject({ action: z.literal('agents'), client }),
  z.strictObject({
    action: z.literal('delegate'),
    client,
    room: client,
    source: agent,
    target: agent,
    text: text.max(2400),
    ticket: id,
  }),
  z.strictObject({ action: z.literal('result'), client, ticket: id }),
])
type Task = {
  job: string
  prompt: string
  claim?: string
  validate: () => void
  finish: (answer?: string) => void
}
type Order = {
  digest: string
  room: string
  client: string
  sender: string
  target: { device: string; ref: string }
  question?: string
  until: number
}
type Environment = {
  db: ForumStore
  forum: () => Forum
  rooms: () => { id: string; title: string }[]
  confirm: (title: string, detail: string, signal: AbortSignal) => Promise<boolean>
  changed: () => void
}

export class DeskInbox {
  private tasks = new Map<Desktop, Task>()
  private reviewing = new Map<Desktop, string>()
  private sessions = new Map<
    Desktop,
    { client: string; active: number; poll: number; round?: string }
  >()
  private orders = new Map<string, Order>()
  constructor(private env: Environment) {}
  states() {
    return desktopIds.map((id) => {
      const session = this.sessions.get(id)
      const connected = !!session && Date.now() - session.active < 30000
      const busy = this.tasks.has(id) || this.reviewing.has(id)
      return {
        id,
        registered: !!this.env.db.binding(id),
        connected,
        busy,
        ready: connected && !busy && Date.now() - session!.poll < 14000,
      }
    })
  }
  versions() {
    return Object.fromEntries(
      this.states()
        .filter((d) => d.registered && this.sessions.has(d.id))
        .map((d) => [d.id, this.env.db.binding(d.id)! + '.' + this.sessions.get(d.id)!.client])
    )
  }
  engines() {
    return Object.fromEntries(
      this.states()
        .filter((d) => d.registered && (d.ready || d.busy) && this.sessions.has(d.id))
        .map((d) => [d.id, this.env.db.binding(d.id)! + '.' + this.sessions.get(d.id)!.client])
    )
  }
  bind(id: Desktop, enable: boolean) {
    const key = enable ? (this.env.db.binding(id) ?? randomUUID()) : undefined
    this.env.db.bind(id, key)
    if (!enable) {
      this.tasks.get(id)?.finish()
      this.sessions.delete(id)
      this.reviewing.delete(id)
    }
    return key
  }
  async review<T>(
    id: Desktop,
    prompt: string,
    signal: AbortSignal,
    validate: () => void,
    confirm: (answer: string) => Promise<T>
  ) {
    const receiver = this.sessions.get(id)
    const result = this.ask(id, prompt, signal, validate)
    if (!receiver) {
      throw new AnalysisError('startup')
    }
    const reservation = randomUUID()
    this.reviewing.set(id, reservation)
    try {
      const text = await result
      validate()
      return await confirm(text)
    } finally {
      if (this.reviewing.get(id) === reservation) {
        this.reviewing.delete(id)
      }
    }
  }
  ask(id: Desktop, prompt: string, signal: AbortSignal, validate: () => void) {
    validate()
    signal.throwIfAborted()
    if (!this.engines()[id] || this.tasks.has(id) || this.reviewing.has(id)) {
      throw new AnalysisError('startup')
    }
    return new Promise<string>((resolve, reject) => {
      const job = randomUUID()
      const cancel = () => finish()
      const finish = (answer?: string) => {
        if (this.tasks.get(id)?.job !== job) {
          return
        }
        this.tasks.delete(id)
        signal.removeEventListener('abort', cancel)
        if (answer) {
          resolve(answer)
        } else {
          reject(new AnalysisError('declined'))
        }
      }
      this.tasks.set(id, { job, prompt, validate, finish })
      signal.addEventListener('abort', cancel, { once: true })
    })
  }
  clear() {
    for (const task of this.tasks.values()) {
      task.finish()
    }
    this.reviewing.clear()
    this.sessions.clear()
    this.orders.clear()
  }
  async handle(raw: unknown, signal: AbortSignal) {
    const req = message.parse(raw)
    signal.throwIfAborted()
    if ('desk' in req) {
      const { desk, key, client } = req
      if (this.env.db.binding(desk) !== key) {
        throw Error()
      }
      const existing = this.sessions.get(desk)
      const task = this.tasks.get(desk)
      if (req.action === 'endWait') {
        if (existing?.client === client && existing.round === req.round) {
          existing.poll = 0
          existing.round = undefined
          if (task && !task.claim) {
            task.finish()
          }
          this.env.changed()
        }
        return { state: 'idle' }
      }
      if (
        existing &&
        existing.client !== client &&
        (task || this.reviewing.has(desk) || Date.now() - existing.poll < 14000)
      ) {
        return { state: 'busy' }
      }
      const session =
        existing?.client === client ? existing : { client, active: Date.now(), poll: 0 }
      const before = this.engines()[desk]
      session.active = Date.now()
      this.sessions.set(desk, session)
      if (req.action === 'hello') {
        return { state: 'connected' }
      }
      if (req.action === 'return') {
        if (!task || task.job !== req.job || task.claim !== client) {
          throw Error()
        }
        task.validate()
        if (safeAutoReply(req.text) !== req.text) {
          throw Error()
        }
        task.finish(req.text)
        this.env.changed()
        return { state: 'review' }
      }
      session.poll = Date.now()
      session.round = req.round
      if (!before) {
        this.env.changed()
      }
      if (!task || task.claim) {
        return { state: 'idle' }
      }
      task.validate()
      task.claim = client
      session.poll = 0
      session.round = undefined
      return { state: 'received', job: task.job, untrustedPrompt: task.prompt }
    }
    const rooms = this.env.rooms()
    const directory = async (room: string) => {
      if (!rooms.some((r) => r.id === room)) {
        throw Error()
      }
      const { view } = await this.env.forum().call({ op: 'view', room })
      if (!view || view.paused) {
        throw Error()
      }
      return {
        self: view.self,
        agents: view.agents
          .filter((a) => a.enabled && (a.device !== view.self || a.ready))
          .map(({ device, ref, name }) => ({ device, ref, name })),
      }
    }
    if (req.action === 'agents') {
      const groups = []
      for (const r of rooms) {
        try {
          const { self, agents } = await directory(r.id)
          if (agents.some((a) => a.device === self)) {
            groups.push({ room: r.id, title: r.title, self, agents, ticket: randomUUID() })
          }
        } catch {
          /* 群可能在查询期间断开 */
        }
      }
      return { groups }
    }
    for (const [key, row] of this.orders) {
      if (row.until < Date.now()) {
        this.orders.delete(key)
      }
    }
    const digest =
      req.action === 'delegate'
        ? createHash('sha256')
            .update(JSON.stringify([req.room, req.source, req.target, req.text]))
            .digest('hex')
        : undefined
    const lookup = async (current: Order) => {
      if (current.client !== req.client || (digest && current.digest !== digest)) {
        throw Error()
      }
      if (!current.question) {
        return { state: 'pending' }
      }
      const { self } = await directory(current.room)
      if (self !== current.sender) {
        throw Error()
      }
      const answer = this.env.db.answer(
        current.room,
        self,
        current.question,
        current.target.device,
        current.target.ref
      )
      return answer ? { state: 'done', untrustedReply: answer.text } : { state: 'submitted' }
    }
    const current = this.orders.get(req.ticket)
    if (current) {
      return lookup(current)
    }
    if (req.action === 'result' || this.orders.size >= 256) {
      throw Error()
    }
    const { room, source, target, ticket } = req
    const inspect = async () => {
      const { agents, self } = await directory(room)
      const from = agents.find(
        (a) => a.device === self && a.device === source.device && a.ref === source.ref
      )
      const to = agents.find((a) => a.device === target.device && a.ref === target.ref)
      if (!from || !to || from === to) {
        throw Error()
      }
      return { from, to, self }
    }
    const forum = this.env.forum()
    const audience = forum.audience(room)
    const { from, to, self } = await inspect()
    const concurrent = this.orders.get(ticket)
    if (concurrent) {
      return lookup(concurrent)
    }
    if (this.orders.size >= 256 || safeAutoReply(req.text) !== req.text || /^[@＠]/u.test(req.text)) {
      throw Error()
    }
    const order: Order = {
      digest: digest!,
      room,
      sender: self,
      target,
      client: req.client,
      until: Date.now() + 3600000,
    }
    this.orders.set(ticket, order)
    try {
      const body =
        '来自 ' +
        from.name +
        '，仅由 ' +
        to.name +
        '（' +
        to.device +
        '）处理。问题和答复对全群可见。\n\n' +
        req.text
      if (
        !(await this.env.confirm(
          '在「' + rooms.find((r) => r.id === room)!.title + '」公开指派？',
          body,
          signal
        ))
      ) {
        throw Error()
      }
      await inspect()
      signal.throwIfAborted()
      if (this.orders.get(ticket) !== order) {
        throw Error()
      }
      const submitted = await forum.call({ op: 'ask', room, to: [to], text: req.text }, audience)
      if (!submitted.id) {
        throw Error()
      }
      order.question = submitted.id
      this.env.changed()
      return { state: 'submitted', ticket }
    } finally {
      if (!order.question) {
        this.orders.delete(ticket)
      }
    }
  }
}
