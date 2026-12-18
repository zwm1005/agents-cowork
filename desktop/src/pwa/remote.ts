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
  z.strictObject({ op: z.literal('stop'), ts, id: ticket }),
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
    ['conflict', 'unsafe', 'unavailable', 'timeout', 'unsupported'].includes(code)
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
    private dsh?: Runtime
  ) {}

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
    task.job = { ...task.job, state, error, approval: undefined, updated: Date.now() }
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
      const { id, project, prompt, state, updated, error } = job
      return {
        remote,
        readable,
        epoch: slot.epoch,
        job: { id, project, provider: job.provider, prompt, state, updated, error, output: '' },
      }
    }
    const canSteer =
      job?.state === 'running' && !!job.turn && !!slot.last?.steer && !slot.last.steering
    return { remote, readable, epoch: slot.epoch, job: job ? { ...job, canSteer } : undefined }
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
      const signature = createHash('sha256')
        .update(JSON.stringify([req.project, req.thread, req.text]))
        .digest('hex')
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
      // 同一目录可能同时出现在两种助手里，两台手机不能同时让它们写入。
      const locks = [project.fingerprint, ...(project.roots ?? [])]
      if (locks.some((key) => this.locks.has(key))) {
        return { error: 'busy' }
      }
      if (slot.used.size >= 1024) {
        this.revoke(ctx.device.id)
        return { error: 'expired' }
      }
      const task: Task = {
        signature,
        guidance: new Map(),
        project,
        locks,
        abort: new AbortController(),
        job: {
          id: req.id,
          project: req.project,
          provider: project.provider,
          thread: req.thread,
          prompt: visible(req.text),
          output: '',
          state: 'starting',
          updated: Date.now(),
        },
      }
      slot.used.add(req.id)
      slot.last = task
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

  private async execute(task: Task, ctx: Context, text: string) {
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
        task.job.thread
      )
      current()
      let rawThread = target.threadId
      const checkThread = () =>
        runtime.catalog.validateTarget(scope, target.projectId, target.cwd, rawThread)
      if (rawThread) {
        task.checkThread = checkThread
      }
      const indexNew = async (id: string) => {
        try {
          await runtime.catalog.validateTarget(scope, target.projectId, target.cwd, id, signal)
          current()
          task.checkThread = checkThread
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
      await runtime.run({
        ...target,
        binary: runtime.binary,
        home: runtime.home,
        text,
        signal,
        validate,
        onThread: (id) => {
          current()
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
        onTurn: (id) => {
          current()
          if (!rawThread) {
            throw new MissingThread()
          }
          task.job = {
            ...task.job,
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
          await validate()
          return this.prompt(task, request)
        },
      })
      await validate()
      this.end(task, 'completed')
    } catch (err) {
      this.end(task, 'failed', failure(err))
    } finally {
      clearTimeout(timeout)
      clearInterval(watch)
      for (const key of task.locks) {
        this.locks.delete(key)
      }
    }
  }
}
