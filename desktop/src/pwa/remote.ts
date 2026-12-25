import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import {
  AccessLost,
  ActiveThread,
  MissingThread,
  reference,
  visible,
  type Catalog,
  type Project,
} from '../mobile/catalog'
import type { PhoneDevice } from './management'
import type { Approval, RemoteJob, RemoteState } from './remote-types'
import type { RunInput } from './codex-runner'
import type { WorkspaceLease } from '../agents/workspace-lock'
import type { phoneWorkspaces } from '../agents/phone-workspace'

const ticket = z.string().regex(/^[a-f0-9]{32}$/)
const ref = z.string().regex(/^[a-f0-9]{64}$/)
const ts = z.number().int()
const instruction = z
  .string()
  .trim()
  .min(1)
  .max(4000)
  .refine((s) => !s.includes('\0'))
export const remoteRequest = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('activity'), ts }),
  z.strictObject({
    op: z.literal('submit'),
    ts,
    id: ticket,
    epoch: ticket,
    project: ref,
    thread: ref.optional(),
    forkFromJob: ticket.optional(),
    queueFromJob: ticket.optional(),
    text: instruction,
  }),
  z.strictObject({
    op: z.literal('steer'),
    ts,
    id: ticket,
    epoch: ticket,
    turn: ref,
    requestId: ticket,
    text: instruction,
  }),
  z.strictObject({
    op: z.literal('answer'),
    ts,
    id: ticket,
    approval: ticket,
    accept: z.boolean(),
  }),
  z.strictObject({ op: z.literal('stop'), ts, id: ticket, withdraw: z.literal(true).optional() }),
])
type Command = z.infer<typeof remoteRequest>
type RemoteCatalog = Pick<Catalog, 'executionTarget' | 'validateTarget'>
export type Runner = (input: RunInput) => Promise<void>
export type Runtime = {
  catalog: RemoteCatalog
  run: Runner
  binary: string
  home: string
}
function authorized(device: PhoneDevice, project: Project) {
  if (project.provider === 'dsh') {
    return (
      device.dsh?.read.includes(project.fingerprint) &&
      device.dsh.remote.includes(project.fingerprint)
    )
  }
  return device.remote?.includes(project.fingerprint)
}
type Context = {
  device: PhoneDevice
  owner: string
  dshOwner?: string
  secret: string
  projects: Project[]
  current: () => boolean
}
type Task = {
  job: RemoteJob
  waitUntil?: number
  retryTimer?: NodeJS.Timeout
  completedTurn?: string
  sharedPending?: boolean
  sharedIssued?: boolean
  lease?: WorkspaceLease
  project: Project
  locks: string[]
  signature: string
  abort: AbortController
  pending?: (accepted: boolean) => void
  steer?: Parameters<NonNullable<RunInput['onSteer']>>[0]
  steering?: boolean
  guidance: Map<string, { signature: string; result: Promise<string | undefined> }>
  indexing?: Promise<void>
  checkThread?: () => Promise<void>
}
type Slot = { epoch: string; last?: Task; used: Set<string> }
const nonce = () => randomBytes(16).toString('hex')
function running(job: RemoteJob) {
  return job.state === 'starting' || job.state === 'running' || job.state === 'approval'
}
function failure(err: unknown) {
  if (err instanceof AccessLost) {
    return 'scope'
  }
  if (err instanceof MissingThread) {
    return 'missing'
  }
  if (err instanceof ActiveThread) {
    return 'conflict'
  }
  const code = err instanceof Error && 'code' in err ? err.code : undefined
  return typeof code === 'string' &&
    [
      'conflict',
      'thread_busy',
      'thread_active',
      'fork_changed',
      'delivery_unknown',
      'unsafe',
      'unavailable',
      'timeout',
      'unsupported',
    ].includes(code)
    ? code
    : 'failed'
}

// 同一个手机只跟踪一轮。设备解绑、改权和服务重启会更换 epoch，旧报文不能再次启动任务。
export class RemoteTasks {
  private slots = new Map<string, Slot>()
  private locks = new Set<string>()
  constructor(
    private catalog: RemoteCatalog,
    private run: Runner,
    private binary: string,
    private home: string,
    private dsh?: Runtime,
    private coordination?: Pick<ReturnType<typeof phoneWorkspaces>, 'tryAcquire'>
  ) {}

  busy(id: string) {
    const job = this.slots.get(id)?.last?.job
    return !!job && running(job)
  }

  private slot(id: string) {
    let slot = this.slots.get(id)
    if (!slot) {
      slot = { epoch: nonce(), used: new Set() }
      this.slots.set(id, slot)
    }
    return slot
  }
  private end(task: Task, state: 'failed' | 'stopped' | 'completed', error?: string) {
    if (!running(task.job)) {
      return
    }
    clearTimeout(task.retryTimer)
    // 共享服务收到输入后、轮次归属确认前，不可声称已成功停止或重试。
    if (task.sharedPending && state === 'stopped') {
      state = 'failed'
      error = 'delivery_unknown'
    }
    const withdrawn = task.job.queue === 'waiting' && state === 'stopped'
    task.job = {
      ...task.job,
      ...(withdrawn ? { queue: 'withdrawn' as const } : {}),
      state,
      error,
      approval: undefined,
      updated: Date.now(),
    }
    task.steer = undefined
    task.pending?.(false)
    if (state !== 'completed') {
      task.abort.abort()
    }
  }
  revoke(id: string) {
    const task = this.slots.get(id)?.last
    this.slots.delete(id)
    if (task) {
      this.end(task, 'stopped')
    }
  }
  private closed = false
  close() {
    this.closed = true
    for (const id of this.slots.keys()) {
      this.revoke(id)
    }
  }
  sweep() {
    for (const [id, slot] of this.slots) {
      const job = slot.last?.job
      if (job && !running(job) && Date.now() - job.updated > 1800000) {
        this.slots.delete(id)
      }
    }
  }
  // 即使最后一轮已经完成，归档或迁出项目的会话也不能由活动接口继续读取。
  async refresh(ctx: Context) {
    const task = this.slots.get(ctx.device.id)?.last
    if (!task || !ctx.current() || !task.checkThread) {
      return
    }
    try {
      await task.checkThread()
    } catch (e) {
      if (this.slots.get(ctx.device.id)?.last === task) {
        this.revoke(ctx.device.id)
      }
      if (!(e instanceof MissingThread)) {
        throw e
      }
    }
  }
  state(ctx: Context): RemoteState {
    const { device, projects, secret } = ctx
    const slot = this.slot(device.id)
    const readable = projects.map((p) => reference(secret, p.id))
    const remote = projects
      .filter((p) => authorized(device, p) && (p.provider !== 'dsh' || (ctx.dshOwner && this.dsh)))
      .map((p) => reference(secret, p.id))
    if (slot.last && !remote.includes(slot.last.job.project)) {
      this.revoke(device.id)
      return { remote, readable, epoch: this.slot(device.id).epoch }
    }
    const job = slot.last?.job
    // 首次索引校验之前只传回用户自己的请求和运行状态，不展示未确认归属的内容。
    if (slot.last?.indexing && job) {
      const { id, project, prompt, state, updated, error, forkFromJob, forkedFrom } = job
      return {
        remote,
        readable,
        epoch: slot.epoch,
        job: {
          id,
          project,
          provider: job.provider,
          prompt,
          state,
          updated,
          error,
          forkFromJob,
          forkedFrom,
          output: '',
        },
      }
    }
    const canSteer =
      job?.state === 'running' && !!job.turn && !!slot.last?.steer && !slot.last.steering
    const queue = projects
      .filter(
        (p) =>
          p.provider !== 'dsh' && authorized(device, p) && device.queue?.includes(p.fingerprint)
      )
      .map((p) => reference(secret, p.id))
    return {
      ...(queue.length ? { queue } : {}),
      remote,
      readable,
      epoch: slot.epoch,
      job: job ? { ...job, canSteer } : undefined,
    }
  }
  async command(ctx: Context, req: Command): Promise<RemoteState | { error: string }> {
    if (this.closed || !ctx.current()) {
      return { error: 'unlinked' }
    }
    const state = this.state(ctx)
    if (req.op === 'activity') {
      return state
    }
    const slot = this.slot(ctx.device.id)
    const prior = slot.last
    if (req.op === 'submit') {
      if (req.epoch !== slot.epoch) {
        return { error: 'expired' }
      }
      const digest = (source?: string) =>
        createHash('sha256')
          .update(JSON.stringify([req.project, req.thread, req.text, source]))
          .digest('hex')
      const signature = digest(req.queueFromJob ? 'queue:' + req.queueFromJob : req.forkFromJob)
      if (slot.used.has(req.id)) {
        if (prior?.job.id === req.id && prior.signature === signature) {
          return state
        }
        return { error: 'conflict' }
      }
      const project = ctx.projects.find((p) => reference(ctx.secret, p.id) === req.project)
      if (!project || !state.remote.includes(req.project)) {
        return { error: 'denied' }
      }
      if (prior && running(prior.job)) {
        return { error: 'busy' }
      }
      if (
        req.queueFromJob &&
        (!state.queue?.includes(req.project) ||
          !req.thread ||
          req.forkFromJob ||
          prior?.job.id !== req.queueFromJob ||
          prior.job.state !== 'failed' ||
          prior.job.turn ||
          !['thread_busy', 'thread_active'].includes(prior.job.error ?? '') ||
          prior.signature !== digest())
      ) {
        return { error: 'denied' }
      }
      // 手机只能从本设备刚刚失败的同一条请求创建分支，不能选择原始轮次或路径。
      if (
        req.forkFromJob &&
        (project.provider === 'dsh' ||
          !req.thread ||
          !prior?.completedTurn ||
          prior.job.id !== req.forkFromJob ||
          !prior.job.canFork ||
          prior.signature !== digest() ||
          prior.job.state !== 'failed' ||
          prior.job.error !== 'thread_busy' ||
          prior.job.project !== req.project ||
          prior.job.thread !== req.thread)
      ) {
        return { error: 'fork_changed' }
      }
      // 同一目录可能同时出现在两种助手里，两台手机不能同时让它们写入。
      const locks = [project.fingerprint, ...(project.roots ?? [])]
      if (locks.some((key) => this.locks.has(key))) {
        return { error: 'busy' }
      }
      if (slot.used.size >= 1024) {
        this.revoke(ctx.device.id)
        return { error: 'expired' }
      }
      let lease: WorkspaceLease | undefined
      if (this.coordination && !req.queueFromJob) {
        try {
          lease = this.coordination.tryAcquire(project.roots, {
            instanceId: project.provider ?? 'codex',
            runId: req.id,
          })
          if (!lease) {
            return { error: 'busy' }
          }
        } catch {
          return { error: 'unavailable' }
        }
      }
      const task: Task = {
        lease,
        signature,
        completedTurn: req.forkFromJob ? prior?.completedTurn : undefined,
        guidance: new Map(),
        project,
        locks,
        abort: new AbortController(),
        job: {
          id: req.id,
          project: req.project,
          provider: project.provider,
          thread: req.forkFromJob ? undefined : req.thread,
          ...(req.forkFromJob ? { forkFromJob: req.forkFromJob, forkedFrom: req.thread } : {}),
          prompt: visible(req.text),
          output: '',
          state: 'starting',
          updated: Date.now(),
        },
      }
      slot.used.add(req.id)
      slot.last = task
      if (req.queueFromJob) {
        task.waitUntil = Date.now() + 15 * 60000
        this.schedule(task, ctx, req.text)
        return this.state(ctx)
      }
      for (const key of locks) {
        this.locks.add(key)
      }
      void this.execute(task, ctx, req.text)
    } else {
      if (!prior || prior.job.id !== req.id) {
        return { error: 'expired' }
      }
      if (req.op === 'steer') {
        if (slot.epoch !== req.epoch || prior.job.turn !== req.turn || !prior.checkThread) {
          return { error: 'steer_closed' }
        }
        const signature = createHash('sha256').update(req.text).digest('hex')
        let entry = prior.guidance.get(req.requestId)
        if (entry && entry.signature !== signature) {
          return { error: 'conflict' }
        }
        if (!entry) {
          if (prior.job.state !== 'running' || !prior.steer || prior.job.approval) {
            return { error: 'steer_closed' }
          }
          if (prior.steering || prior.guidance.size >= 128) {
            return { error: 'busy' }
          }
          // 先登记幂等请求。网络重试共享本次应答，不重发，也不回退为新一轮。
          prior.steering = true
          const send = prior.steer
          const result = Promise.resolve().then(async () => {
            try {
              if (!ctx.current() || prior.steer !== send || prior.job.state !== 'running') {
                return 'steer_closed'
              }
              await send(req.text, req.requestId)
              prior.job = {
                ...prior.job,
                acceptedGuidance: [...(prior.job.acceptedGuidance ?? []), req.requestId],
                updated: Date.now(),
              }
            } catch (err) {
              const code = failure(err)
              return code === 'conflict' ? 'steer_closed' : code
            } finally {
              prior.steering = false
            }
          })
          entry = { signature, result }
          prior.guidance.set(req.requestId, entry)
        }
        const error = await entry.result
        if (!ctx.current()) {
          return { error: 'unlinked' }
        }
        if (error) {
          return { error }
        }
        await this.refresh(ctx)
        if (!ctx.current() || this.slots.get(ctx.device.id)?.last !== prior) {
          return { error: 'steer_closed' }
        }
      } else if (req.op === 'stop') {
        if (req.withdraw && prior.job.queue !== 'waiting') {
          return { error: 'expired' }
        }
        this.end(prior, 'stopped')
      } else {
        const { approval } = prior.job
        if (
          !approval ||
          approval.id !== req.approval ||
          approval.expires <= Date.now() ||
          !prior.pending
        ) {
          return { error: 'expired' }
        }
        prior.pending(req.accept)
      }
    }
    return this.state(ctx)
  }

  private prompt(task: Task, request: Omit<Approval, 'id' | 'expires'>) {
    if (task.pending || task.abort.signal.aborted || !running(task.job)) {
      return Promise.resolve(false)
    }
    const expires = Date.now() + 180000
    const approval = { ...request, id: nonce(), expires }
    task.job = { ...task.job, approval, state: 'approval', updated: Date.now() }
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => this.end(task, 'failed', 'timeout'), expires - Date.now())
      task.pending = (allowed) => {
        clearTimeout(timer)
        task.pending = undefined
        if (running(task.job)) {
          task.job = { ...task.job, approval: undefined, state: 'running', updated: Date.now() }
        }
        resolve(allowed && expires > Date.now() && !task.abort.signal.aborted)
      }
    })
  }

  // 等待时不占工作区，不另建会话。每次尝试都重新检查原设备授权、目录锁和会话归属。
  private schedule(task: Task, ctx: Context, text: string) {
    task.job = { ...task.job, state: 'starting', queue: 'waiting', updated: Date.now() }
    task.retryTimer = setTimeout(() => {
      if (!running(task.job)) {
        return
      }
      if (
        !ctx.current() ||
        !authorized(ctx.device, task.project) ||
        !ctx.device.queue?.includes(task.project.fingerprint)
      ) {
        this.end(task, 'failed', 'scope')
        return
      }
      if (Date.now() >= task.waitUntil!) {
        this.end(task, 'failed', 'timeout')
        return
      }
      if (task.locks.some((k) => this.locks.has(k))) {
        this.schedule(task, ctx, text)
        return
      }
      try {
        if (this.coordination) {
          task.lease =
            this.coordination.tryAcquire(task.project.roots, {
              instanceId: 'codex',
              runId: task.job.id,
            }) ?? undefined
          if (!task.lease) {
            this.schedule(task, ctx, text)
            return
          }
        }
      } catch {
        this.end(task, 'failed', 'unavailable')
        return
      }
      for (const key of task.locks) {
        this.locks.add(key)
      }
      task.job = { ...task.job, queue: 'checking', updated: Date.now() }
      void this.execute(task, ctx, text)
    }, 5000)
    task.retryTimer.unref()
  }
  private async execute(task: Task, ctx: Context, text: string) {
    let uncertain = false
    let wait = false
    const signal = task.abort.signal
    const isDsh = task.project.provider === 'dsh'
    const owner = isDsh ? ctx.dshOwner : ctx.owner
    const runtime = isDsh
      ? this.dsh
      : { catalog: this.catalog, run: this.run, binary: this.binary, home: this.home }
    const timeout = setTimeout(() => this.end(task, 'failed', 'timeout'), 30 * 60000)
    let watch: NodeJS.Timeout | undefined
    const current = () => {
      signal.throwIfAborted()
      if (!ctx.current() || !authorized(ctx.device, task.project)) {
        throw new AccessLost()
      }
    }
    try {
      current()
      if (!runtime || !owner) {
        throw new AccessLost()
      }
      const scope = { owner, projects: [task.project.fingerprint] }
      const target = await runtime.catalog.executionTarget(
        scope,
        ctx.secret,
        task.job.project,
        task.job.forkedFrom ?? task.job.thread
      )
      current()
      if (
        task.waitUntil &&
        (!target.threadId ||
          reference(ctx.secret, target.projectId, target.threadId) !== task.job.thread)
      ) {
        throw new MissingThread()
      }
      if (task.waitUntil && Date.now() >= task.waitUntil) {
        this.end(task, 'failed', 'timeout')
        return
      }
      const fork = !!task.job.forkFromJob
      if (
        fork &&
        (!target.threadId ||
          !task.completedTurn ||
          target.completedTurn !== task.completedTurn ||
          target.legacy)
      ) {
        this.end(task, 'failed', 'fork_changed')
        return
      }
      if (!fork && !target.legacy && !isDsh) {
        task.completedTurn = target.completedTurn
      }
      let rawThread = fork ? undefined : target.threadId
      const checkThread = (id: string) => () =>
        runtime.catalog.validateTarget(scope, target.projectId, target.cwd, id)
      if (target.threadId) {
        task.checkThread = checkThread(target.threadId)
      }
      const indexNew = async (id: string) => {
        try {
          await runtime.catalog.validateTarget(scope, target.projectId, target.cwd, id, signal)
          current()
          task.checkThread = checkThread(id)
          task.indexing = undefined
        } catch (error) {
          this.end(task, 'failed', failure(error))
        }
      }
      const validate = async () => {
        await task.indexing
        current()
        if (task.checkThread) {
          await task.checkThread()
        } else {
          await runtime.catalog.validateTarget(scope, target.projectId, target.cwd)
        }
        current()
      }
      await validate()
      let checking = false
      watch = setInterval(() => {
        if (checking) {
          return
        }
        checking = true
        void validate()
          .catch((e) => this.end(task, 'failed', failure(e)))
          .finally(() => {
            checking = false
          })
      }, 10000)
      let approvalRevision = 0
      if (task.waitUntil && Date.now() >= task.waitUntil) {
        this.end(task, 'failed', 'timeout')
        return
      }
      await runtime.run({
        ...target,
        submitBefore: task.waitUntil,
        forkTurnId: fork ? task.completedTurn : undefined,
        // 已校验本设备的工作区执行权限。只允许原会话续聊尝试本机共享连接。
        sharedOwner:
          process.platform === 'darwin' && !isDsh && !fork && target.threadId ? owner : undefined,
        binary: runtime.binary,
        home: runtime.home,
        text,
        signal,
        validate,
        onThread: (id) => {
          current()
          if (fork && id === target.threadId) {
            throw new MissingThread()
          }
          if (rawThread && rawThread !== id) {
            throw new MissingThread()
          }
          if (!rawThread) {
            rawThread = id
            task.indexing = indexNew(id)
          }
          task.job = {
            ...task.job,
            thread: reference(ctx.secret, target.projectId, id),
            state: 'running',
            updated: Date.now(),
          }
        },
        onSharedSubmit: () => {
          task.sharedPending = true
          task.sharedIssued = true
        },
        onTurn: (id) => {
          current()
          task.sharedPending = false
          if (!rawThread) {
            throw new MissingThread()
          }
          task.job = {
            ...task.job,
            ...(task.waitUntil ? { queue: 'accepted' as const } : {}),
            turn: reference(ctx.secret, rawThread, id),
            updated: Date.now(),
          }
        },
        onSteer: (steer) => {
          current()
          task.steer = steer
        },
        onMessages: (messages) => {
          if (signal.aborted || !ctx.current() || !running(task.job)) {
            return
          }
          task.job = { ...task.job, messages, updated: Date.now() }
        },
        onText: (message) => {
          if (signal.aborted || !ctx.current() || !running(task.job)) {
            return
          }
          task.job = { ...task.job, output: visible(message), updated: Date.now() }
        },
        approve: async (request) => {
          const revision = approvalRevision
          await validate()
          if (revision !== approvalRevision) {
            return false
          }
          return this.prompt(task, request)
        },
        onApprovalResolved: () => {
          approvalRevision++
          task.pending?.(false)
        },
      })
      task.sharedIssued = false
      await validate()
      this.end(task, 'completed')
    } catch (err) {
      const code = !isDsh && err instanceof ActiveThread ? 'thread_active' : failure(err)
      uncertain = code === 'delivery_unknown' || !!task.sharedIssued
      if (
        task.waitUntil &&
        !uncertain &&
        !task.job.turn &&
        running(task.job) &&
        (code === 'thread_busy' || code === 'thread_active')
      ) {
        wait = true
        return
      }
      if (code === 'thread_busy' && !isDsh && !task.job.forkFromJob && !task.job.turn) {
        // 只传固定原因，避免泄露本机路径、账号或底层 RPC 错误。
        const reason = err instanceof Error && 'busyReason' in err ? err.busyReason : undefined
        task.job = {
          ...task.job,
          canFork: !!task.completedTurn,
          busyReason:
            process.platform !== 'darwin'
              ? 'unsupported'
              : reason === 'no_connection' || reason === 'not_loaded'
                ? reason
                : undefined,
        }
      }
      this.end(task, 'failed', code)
    } finally {
      clearTimeout(timeout)
      clearInterval(watch)
      try {
        if (uncertain) {
          task.lease?.quarantine()
        } else {
          task.lease?.release()
        }
      } catch {
        // 数据库异常保留持有记录，禁止把清理失败解释为可以安全重试。
        uncertain = true
      }
      if (uncertain) {
        task.job = { ...task.job, state: 'failed', error: 'delivery_unknown' }
      }
      for (const key of task.locks) {
        this.locks.delete(key)
      }
      if (wait && !uncertain && running(task.job)) {
        this.schedule(task, ctx, text)
      }
    }
  }
}
