import { randomUUID } from 'node:crypto'
import type { Approval, RunEvent, RunState, Snapshot, TrustedContext } from './contracts'
import type { RunJournal } from './journal'

type Payload<T> = T extends Snapshot ? Omit<T, keyof Snapshot> : never
type EventData = Payload<RunEvent>
type Prompt =
  | { action: 'tool'; summary: string }
  | { action: 'outboundText'; destination: string; text: string }
export const active = (state: RunState) =>
  ['queued', 'starting', 'running', 'approval', 'stopping'].includes(state)
type Pending = { request: Approval; finish: (allowed: boolean) => void }

export class Run {
  readonly controller = new AbortController()
  private buffer: RunEvent[] = []
  private waiters = new Set<() => void>()
  private pending?: Pending
  private deadline?: NodeJS.Timeout
  private dispatched = false
  private bytes = 0
  private settle!: () => void
  readonly finished = new Promise<void>((resolve) => {
    this.settle = resolve
  })
  constructor(
    readonly ctx: TrustedContext,
    readonly access: string,
    private readonly journal: RunJournal,
    private current: Snapshot,
    private readonly handoff?: string,
    private readonly notify?: (event: RunEvent) => void
  ) {
    this.buffer.push({ ...current, kind: 'state' })
  }
  get snapshot() {
    return { ...this.current }
  }
  get signal() {
    return this.controller.signal
  }
  get prompt() {
    return this.pending?.request
  }
  get started() {
    return this.dispatched
  }
  markDispatched() {
    this.signal.throwIfAborted()
    if (this.current.state !== 'running' || this.dispatched) {
      throw Error('任务未就绪')
    }
    this.dispatched = true
  }
  private wake() {
    for (const notify of this.waiters) {
      notify()
    }
    this.waiters.clear()
    try {
      const latest = this.buffer.at(-1)
      if (latest && latest.kind !== 'text') {
        this.notify?.(structuredClone(latest))
      }
    } catch {
      // 窗口刷新失败不能改变已持久化的任务结果。
    }
  }
  publish(state: RunState, data: EventData = { kind: 'state' }, errorCode?: string) {
    if (
      !active(this.current.state) ||
      (this.current.state === 'stopping' && state !== 'cancelled' && state !== 'unknown')
    ) {
      return
    }
    const { seq, runId } = this.current
    const next = { runId, state, seq: seq + 1, ...(errorCode ? { errorCode } : {}) }
    try {
      const allowed =
        data.kind === 'analysis' &&
        'intent' in data.result &&
        (data.result.intent === 'task' || data.result.intent === 'question')
      this.journal.advance(this.current, next, allowed ? this.handoff : undefined)
    } catch (error) {
      this.current = { runId, state: 'unknown', seq: seq + 1, errorCode: 'JOURNAL' }
      this.buffer.push({ ...this.current, kind: 'state' })
      clearTimeout(this.deadline)
      this.controller.abort()
      this.pending?.finish(false)
      this.settle()
      this.wake()
      throw error
    }
    this.current = next
    this.buffer.push({ ...next, ...data })
    if (this.buffer.length > 256) {
      this.buffer.shift()
    }
    if (!active(state)) {
      clearTimeout(this.deadline)
      this.pending?.finish(false)
      this.settle()
    }
    this.wake()
  }
  delta(text: string) {
    // 增量不是最终回复。群内只能拿到原业务允许的最终结果。
    if (this.ctx.entry === 'group' || this.current.state !== 'running' || !text) {
      return
    }
    this.bytes += Buffer.byteLength(text)
    if (this.bytes <= 1024 * 1024) {
      this.publish('running', { kind: 'text', delta: text })
    }
  }
  async ask(prompt: Prompt, timeout: number, notify: (request: Approval) => void) {
    this.signal.throwIfAborted()
    if (this.pending || this.current.state !== 'running') {
      throw Error('审批状态无效')
    }
    const request = { ...prompt, approvalId: randomUUID(), expires: Date.now() + timeout }
    this.publish('approval', { kind: 'approval', ...request })
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => finish(false), timeout)
      const finish = (allowed: boolean) => {
        if (this.pending?.request !== request) {
          return
        }
        clearTimeout(timer)
        this.pending = undefined
        if (this.current.state === 'approval') {
          try {
            this.publish('running')
          } catch {
            resolve(false)
            return
          }
        }
        resolve(allowed && Date.now() < request.expires && !this.signal.aborted)
      }
      this.pending = { request, finish }
      try {
        notify({ ...request })
      } catch {
        finish(false)
      }
    })
  }
  answer(approvalId: string, approved: boolean) {
    const pending = this.pending
    if (
      !pending ||
      pending.request.approvalId !== approvalId ||
      Date.now() >= pending.request.expires
    ) {
      throw Error('审批不存在或已失效')
    }
    pending.finish(approved)
  }
  stop(timeout: number) {
    if (!active(this.current.state) || this.signal.aborted) {
      return
    }
    this.publish('stopping')
    this.controller.abort()
    this.pending?.finish(false)
    if (!this.dispatched) {
      this.publish('cancelled')
      return
    }
    // 中断连接不等于停止成功。等待底层明确确认，否则保留写入占用。
    this.deadline = setTimeout(() => {
      try {
        this.publish('unknown', undefined, 'STOP_UNCONFIRMED')
      } catch {
        // publish 在持久化失败时也会阻断后续结果。
      }
    }, timeout)
  }
  async *stream(after: number) {
    for (;;) {
      const next = this.buffer.find((event) => event.seq > after)
      if (next) {
        after = next.seq
        yield structuredClone(next)
        continue
      }
      if (!active(this.current.state)) {
        return
      }
      await new Promise<void>((resolve) => this.waiters.add(resolve))
    }
  }
}
