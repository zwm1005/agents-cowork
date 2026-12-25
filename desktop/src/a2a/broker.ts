import { localId, messageSchema, terminal, type Scope, type Task } from '../tasks/model'
import { TaskRuleError, TaskService } from '../tasks/service'
import type { TaskStore } from '../tasks/store'
import { RpcFault, type Api, type Runner, type Snapshot, type Turn } from './contract'
import { digest } from '../agents/journal'

type Caller = {
  scope: Scope
  service: TaskService
  root: string
  valid: () => boolean
  revoke: () => void
  jobs: Map<string, Job>
}
type Job = {
  caller: Caller
  task: Task
  started: boolean
  controller: AbortController
  waiters: Set<(ok: boolean) => void>
}

const skills =
  /^(?:你(?:都)?(?:能|会|可以)做(?:些)?什么|你有(?:哪些|什么)(?:技能|能力|功能)|what can you do)[?？。!！.]*$/iu
const description =
  '我可以做只读分析，包括计算、解读文本和分析已授权工作区的脱敏片段。不能修改文件、执行命令或转派任务。'

function checked<T>(fn: () => T): T {
  try {
    return fn()
  } catch (error) {
    if (error instanceof TaskRuleError) {
      throw new RpcFault(
        { missing: -32001, closed: -32004, busy: -32000, invalid: -32602 }[error.kind]
      )
    }
    throw error
  }
}

function read(caller: Caller, id: string) {
  if (!localId.safeParse(id).success) {
    throw new RpcFault(-32001)
  }
  return checked(() => caller.service.get(id))
}

// 只有用户输入和已对外展示的状态消息属于 history。最终产物独立返回。
function turns(caller: Caller, id: string): Turn[] {
  const { events, messages } = caller.service.history(id, false)
  const byId = new Map(messages.map((m) => [m.messageId, m]))
  const history: Turn[] = []
  for (const event of events) {
    const message = byId.get(event.messageId)
    if (message) {
      history.push({ role: 'user', messageId: message.messageId, text: message.text })
      byId.delete(event.messageId)
    }
    if (event.statusText) {
      history.push({
        role: 'agent',
        messageId: id + ':' + event.revision,
        text: event.statusText,
      })
    }
  }
  return history
}

function snapshot(caller: Caller, task: Task, length?: number): Snapshot {
  const history = length === 0 ? [] : turns(caller, task.id)
  return { task, history: length === undefined ? history : history.slice(-length) }
}

// 一个任务可以有多个同步请求。断线时立即摘除对应等待者，绝不因此中止已提交的任务。
function wait(job: Job, signal: AbortSignal, code = -32603) {
  return new Promise<void>((resolve, reject) => {
    const finish = (ok: boolean) => {
      job.waiters.delete(finish)
      signal.removeEventListener('abort', abort)
      if (ok) {
        resolve()
      } else {
        reject(new RpcFault(code))
      }
    }
    const abort = () => finish(false)
    if (signal.aborted) {
      abort()
      return
    }
    job.waiters.add(finish)
    signal.addEventListener('abort', abort, { once: true })
  })
}

export class Broker {
  private callers = new Map<string, Caller>()
  private queue = new Set<Job>()
  private running?: Job
  private closed = false

  constructor(
    private store: TaskStore,
    private run: Runner
  ) {}

  get busy() {
    return this.queue.size > 0 || !!this.running
  }

  add(scope: Scope, root: string, authorized: () => boolean): Api {
    const { principal } = scope
    if (this.closed || scope.source !== 'incoming' || this.callers.has(principal)) {
      throw new Error('调用者不可用')
    }
    let live = true
    const valid = () => {
      try {
        return live && authorized()
      } catch {
        return false
      }
    }
    const service = new TaskService(this.store, scope, valid)
    const caller: Caller = {
      scope: { ...scope },
      service,
      root,
      valid,
      revoke: () => {
        live = false
      },
      jobs: new Map(),
    }
    // 仅重新领取从未开始的工作，异常退出时已经领取的任务交由本机核实。
    service.recover()
    const pending = service.list({ state: 'SUBMITTED', limit: 100 })
    this.callers.set(principal, caller)
    for (const task of pending.items.reverse()) {
      this.enqueue(caller, task)
    }
    return {
      principal,
      valid,
      get: (id, length) => snapshot(caller, read(caller, id), length),
      list: ({
        contextId,
        state,
        after,
        cursor,
        limit = 50,
        historyLength = 0,
        includeArtifacts = false,
      }) => {
        const page = checked(() =>
          service.list({ contextId, state, after, cursor, limit, includeArtifacts })
        )
        return { ...page, items: page.items.map((task) => snapshot(caller, task, historyLength)) }
      },
      send: async (input, immediately, signal, length) => {
        const parsed = messageSchema.safeParse(input)
        if (!parsed.success) {
          if (
            (input.taskId && !localId.safeParse(input.taskId).success) ||
            input.referenceTaskIds?.some((id) => !localId.safeParse(id).success)
          ) {
            throw new RpcFault(-32001)
          }
          throw new RpcFault(-32602)
        }
        const m = parsed.data
        if (m.revision !== undefined || m.attachmentDigest || m.text.length > 65536) {
          throw new RpcFault(-32602)
        }
        // 本机执行池串行。已有别人在执行时，本调用者可再排队三项。
        const capacity = !this.running || this.running.caller === caller ? 4 : 3
        const accepted = checked(() =>
          service.submit(m, {
            directText: skills.test(m.text.trim()) ? description : undefined,
            available: caller.jobs.size < capacity,
          })
        )
        if ('direct' in accepted) {
          return accepted
        }
        const { task, created } = accepted
        if (created) {
          this.enqueue(caller, task)
        }
        if (!immediately && (task.state === 'SUBMITTED' || task.state === 'WORKING')) {
          const job = caller.jobs.get(task.id)
          if (!job) {
            throw new RpcFault(-32603)
          }
          await wait(job, signal)
          return snapshot(caller, read(caller, task.id), length)
        }
        return snapshot(caller, task, length)
      },
      cancel: (id) => this.cancel(caller, id),
    }
  }

  private enqueue(caller: Caller, task: Task) {
    const job: Job = {
      caller,
      task,
      started: false,
      controller: new AbortController(),
      waiters: new Set(),
    }
    caller.jobs.set(task.id, job)
    this.queue.add(job)
    this.pump()
  }

  private settle(job: Job, ok: boolean) {
    this.queue.delete(job)
    if (job.caller.jobs.get(job.task.id) === job) {
      job.caller.jobs.delete(job.task.id)
    }
    for (const finish of job.waiters) {
      finish(ok)
    }
  }

  private pump() {
    const job = this.queue.values().next().value
    if (!job || this.running || this.closed) {
      return
    }
    this.running = job
    queueMicrotask(async () => {
      let ok = false
      try {
        if (this.queue.has(job) && job.caller.valid()) {
          ok = await this.execute(job)
        }
      } catch {
        // 存储或授权异常时保留持久化状态，等待恢复，不能重新调用模型。
      } finally {
        const { caller } = job
        const { principal } = caller.scope
        if (!ok && this.callers.get(principal) === caller && !caller.valid()) {
          this.remove(principal)
        }
        this.running = undefined
        this.settle(job, ok)
        this.pump()
      }
    })
  }

  private async execute(job: Job) {
    const {
      caller,
      controller: { signal },
    } = job
    const { root, service } = caller
    if (job.task.state === 'SUBMITTED') {
      job.task = service.claim(job.task.id, job.task.revision)
    }
    const lease = job.task
    job.started = true
    let result: Awaited<ReturnType<Runner>>
    try {
      const history = turns(caller, lease.id)
      const references = (lease.referenceTaskIds ?? []).flatMap((id) => {
        const task = service.get(id)
        return task.artifact ? [task.artifact.text] : []
      })
      const { service: name, project, binding, principal, epoch } = caller.scope
      result = await this.run({
        root,
        history,
        references,
        signal,
        lease: {
          principal: digest(principal),
          scopeId: digest([name, project, binding]),
          grantRevision: epoch ?? 0,
          requestId: lease.runId!,
          valid: caller.valid,
        },
      })
    } catch (error) {
      if (!caller.valid()) {
        return false
      }
      // 只有执行器确认已停止才会抛出 signal.reason，超时或其他异常不作为停止确认。
      if (signal.aborted && error === signal.reason) {
        service.confirmStopped(lease.id, lease.runId!)
        return true
      }
      result = { state: 'FAILED', text: '只读分析失败，请联系服务提供方核实。' }
    }
    if (!caller.valid()) {
      return false
    }
    if (!result.text.trim() || Buffer.byteLength(result.text) > 1024 * 1024) {
      result = { state: 'FAILED', text: '只读分析结果为空或超过大小限制。' }
    }
    if (signal.aborted && result.state === 'INPUT_REQUIRED') {
      service.interrupt(lease.id, lease.runId!)
    } else {
      service.finish(lease, result.state, result.text)
    }
    return true
  }

  private async cancel(caller: Caller, id: string) {
    const task = read(caller, id)
    if (task.state === 'CANCELED') {
      return snapshot(caller, task)
    }
    if (terminal(task.state)) {
      throw new RpcFault(-32002)
    }
    const job = caller.jobs.get(id)
    const pending = caller.service.requestCancel(id, task.revision)
    if (job?.started) {
      job.controller.abort()
      await wait(job, AbortSignal.timeout(3000), -32002)
    } else if (job) {
      // 补充消息提交时已取得新代次，仍在队列中时可直接确认未调用执行器。
      if (pending.cancelRequested) {
        caller.service.confirmStopped(id, pending.runId!)
      }
      this.settle(job, true)
    }
    const result = read(caller, id)
    if (result.state !== 'CANCELED') {
      throw new RpcFault(-32002)
    }
    return snapshot(caller, result)
  }

  remove(principal: string) {
    const caller = this.callers.get(principal)
    if (!caller) {
      return
    }
    this.callers.delete(principal)
    caller.revoke()
    // 先收回所有远程句柄。即使凭据已过期，也由本机收尾同一授权范围内的在途记录。
    let cleanup: TaskService | undefined
    for (const job of caller.jobs.values()) {
      const { task } = job
      try {
        cleanup ??= new TaskService(this.store, caller.scope, () => !this.callers.has(principal))
        if (job.started) {
          cleanup.interrupt(task.id, task.runId!)
        } else {
          const pending = cleanup.requestCancel(task.id, task.revision)
          if (pending.cancelRequested) {
            cleanup.confirmStopped(task.id, pending.runId!)
          }
        }
      } catch {
        // 存储不可用时仍须中止执行并拒绝在途响应。
      }
      job.controller.abort()
      this.settle(job, false)
    }
  }

  close() {
    this.closed = true
    for (const id of this.callers.keys()) {
      this.remove(id)
    }
  }
}
