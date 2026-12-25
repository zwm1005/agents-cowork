import { z } from 'zod'
import { runErrorCode } from '../auto-errors'
import { visible } from '../pwa/visible'
import { canStart, visibleAgent } from './capabilities'
import {
  acceptsAnalysis,
  analysis,
  analysisRequest,
  decision,
  executionContext,
  runRequest,
  trustedContext,
  type AgentService,
  type AgentInfo,
  type Approval,
  type Answer,
  type Decision,
  type Feature,
  type RunEvent,
  type Snapshot,
  type RunRequest,
  type LocalRequest,
  type RemoteRequest,
  type AnalysisRequest,
  type TrustedContext,
  type ExecutionContext,
} from './contracts'
import { RunJournal, digest, ownerKey, snapshot } from './journal'
import { active, Run } from './runs'
import type { createWorkspaceLock, WorkspaceLease } from './workspace-lock'

// 由入口从受信注册表和当前授权生成。identity 包含实例、账号、来源以及策略/凭据修订。
type Grant = { agent: AgentInfo; identity: string; allowed: readonly Feature[] }
export type Access = Grant &
  (
    | { mode: 'local'; workspaceRef: string; root: string; dshFingerprint?: string }
    | { mode: 'remoteText'; destination: string }
    | { mode: 'analysis'; purposes: readonly AnalysisRequest['purpose'][] }
  )
type LocalAccess = Extract<Access, { mode: 'local' }>
type RemoteAccess = Extract<Access, { mode: 'remoteText' }>
type Task = RunRequest | AnalysisRequest
type DriverState =
  'completed' | 'inputRequired' | 'authRequired' | 'failed' | 'cancelled' | 'rejected' | 'unknown'
export type DriverResult = { state: DriverState; answer?: Answer }
type Control = {
  runId: string
  signal: AbortSignal
  validate: () => Promise<void>
}
export type LocalInput = Control & {
  ctx: ExecutionContext
  req: LocalRequest
  access: LocalAccess
  emit: (text: string) => void
  approve: (summary: string) => Promise<boolean>
}
export type RemoteInput = Control & {
  access: RemoteAccess
  ownerKey: string
  requestKey: string
  // 仅传本机续办引用，驱动从已校验的任务映射中解析，绝不传整个原始消息对象。
  text: string
  continuationRef?: string
}
export type AnalysisInput = Control & {
  req: AnalysisRequest
  agentRef: string
  readTools?: import('./mcp-grant').ReadTools
  canQuery?: boolean
}
export type ServiceOptions = {
  onRun?: (ctx: TrustedContext, req: Task, access: Access, initial: Snapshot) => void
  onEvent?: (ctx: TrustedContext, event: RunEvent) => void
  journal: RunJournal
  workspaces?: Pick<ReturnType<typeof createWorkspaceLock>, 'acquire' | 'tryAcquire'>
  authorize: (ctx: TrustedContext) => Promise<readonly Access[]>
  // 可选的历史、图片和续办引用必须由原入口验证，未接入该入口就拒绝。
  validateRefs?: (ctx: TrustedContext, req: Task, access: Access) => Promise<boolean>
  reserve?: (ctx: TrustedContext, requestId: string) => void
  drivers: Partial<
    Record<'codex' | 'dsh' | 'acp' | 'claude', (input: LocalInput) => Promise<DriverResult>>
  >
  remote?: (input: RemoteInput) => Promise<DriverResult>
  isolated?: (input: AnalysisInput, ctx: TrustedContext) => Promise<unknown>
  // 主进程的受信回调负责投递给电脑主人，不能通过群消息代批。
  notifyOwner?: (runId: string, ctx: TrustedContext, request: Approval) => void
  isOwner?: (actor: TrustedContext, source: TrustedContext) => boolean
  approvalMs?: number
  stopMs?: number
}
const answer = z.strictObject({
  outcome: z.enum(['answer', 'clarify', 'manual', 'chat']),
  text: z.string().min(1).max(2_000_032),
})
const driverResult = z.strictObject({
  state: z.enum([
    'completed',
    'inputRequired',
    'authRequired',
    'failed',
    'cancelled',
    'rejected',
    'unknown',
  ]),
  answer: answer.optional(),
})
function matches(ctx: TrustedContext, task: Task, grant: Access) {
  if (!grant.identity) {
    return false
  }
  if ('purpose' in task) {
    return (
      grant.mode === 'analysis' &&
      grant.agent.kind === 'codex' &&
      grant.purposes.includes(task.purpose) &&
      grant.allowed.includes('isolatedAnalysis') &&
      grant.agent.features.includes('isolatedAnalysis')
    )
  }
  if (
    grant.mode !== task.target ||
    !canStart(visibleAgent(ctx, grant.agent, grant.allowed), task)
  ) {
    return false
  }
  return grant.mode === 'remoteText'
    ? !!grant.destination
    : task.target === 'local' && !!grant.root && task.workspaceRef === grant.workspaceRef
}
function hasRefs(task: Task) {
  return 'purpose' in task
    ? 'imageRef' in task && !!task.imageRef
    : task.target === 'remoteText'
      ? !!task.continuationRef
      : !!(task.sessionRef || task.imageRef)
}
function accessKey(access: Access) {
  return digest(access)
}
function denied(): never {
  throw Error('助手不可用或授权已变更')
}

export class UnifiedAgentService implements AgentService {
  private runs = new Map<string, Run>()
  private groups = new Map<string, Promise<void>>()
  private admissions = new Map<string, Promise<void>>()
  private pending = new Map<TrustedContext, AbortController>()
  private groupCount = 0
  constructor(private readonly options: ServiceOptions) {}
  async list(context: TrustedContext) {
    const ctx = trustedContext.parse(context)
    if (ctx.entry === 'board' || ctx.entry === 'a2aInbound') {
      return []
    }
    const result = new Map<string, AgentInfo>()
    for (const grant of await this.options.authorize(ctx)) {
      if (
        grant.mode === 'analysis' ||
        !grant.identity ||
        (grant.mode === 'remoteText') !== (grant.agent.kind === 'a2a')
      ) {
        continue
      }
      const agent = visibleAgent(ctx, grant.agent, grant.allowed)
      if (canStart(agent) && this.available(grant)) {
        result.set(agent.agentRef, agent)
      }
    }
    return [...result.values()]
  }
  async run(context: ExecutionContext, request: RunRequest) {
    return this.submit(executionContext.parse(context), runRequest.parse(request))
  }
  async analyze(context: TrustedContext, request: AnalysisRequest) {
    const ctx = trustedContext.parse(context)
    const req = analysisRequest.parse(request)
    if (!acceptsAnalysis(ctx, req)) {
      denied()
    }
    return this.submit(ctx, req)
  }
  private available(grant: Access) {
    const { drivers, remote, isolated } = this.options
    switch (grant.mode) {
      case 'remoteText':
        return !!remote
      case 'analysis':
        return !!isolated
      case 'local':
        return (
          !!this.options.workspaces && grant.agent.kind !== 'a2a' && !!drivers[grant.agent.kind]
        )
    }
  }
  private async resolve(ctx: TrustedContext, req: Task) {
    const grants = (await this.options.authorize(ctx)).filter((g) => matches(ctx, req, g))
    if (grants.length !== 1 || !this.available(grants[0])) {
      denied()
    }
    const access = structuredClone(grants[0])
    if (hasRefs(req) && !(await this.options.validateRefs?.(ctx, req, access))) {
      denied()
    }
    return access
  }
  private async submit(ctx: TrustedContext, req: Task) {
    const pending = new AbortController()
    this.pending.set(ctx, pending)
    try {
      return await this.enqueue(ctx, req, pending.signal)
    } finally {
      this.pending.delete(ctx)
    }
  }
  private async enqueue(ctx: TrustedContext, req: Task, signal: AbortSignal) {
    if (ctx.entry !== 'group') {
      return this.admit(ctx, req, signal)
    }
    // 探测耗时不同也要按收件顺序入队。不同群互不等待。
    const group = ctx.scopeId
    const admitted = (this.admissions.get(group) ?? Promise.resolve()).then(() =>
      this.admit(ctx, req, signal)
    )
    const tail = admitted.then(
      () => {},
      () => {}
    )
    this.admissions.set(group, tail)
    try {
      return await admitted
    } finally {
      if (this.admissions.get(group) === tail) {
        this.admissions.delete(group)
      }
    }
  }
  private async admit(ctx: TrustedContext, req: Task, signal: AbortSignal) {
    signal.throwIfAborted()
    const grant = await this.resolve(ctx, req)
    signal.throwIfAborted()
    const key = accessKey(grant)
    const { created, current, reserve, handoff } = this.options.journal.claim(
      ctx,
      req,
      key,
      ctx.entry !== 'group' || this.groupCount < 4,
      grant.identity
    )
    if (!created) {
      return this.latest(current)
    }
    const run = new Run(ctx, key, this.options.journal, { ...current }, handoff, (event) =>
      this.options.onEvent?.(ctx, event)
    )
    this.runs.set(current.runId, run)
    try {
      this.options.onRun?.(ctx, req, grant, current)
      if (reserve) {
        this.options.reserve?.({ ...ctx }, req.requestId)
      }
    } catch {
      run.publish('rejected', undefined, 'RESERVATION')
      this.forget(run)
      return run.snapshot
    }
    const group = ctx.entry === 'group' ? ctx.scopeId : undefined
    if (group) {
      this.groupCount++
    }
    const previous = group ? this.groups.get(group) : undefined
    const tail = Promise.resolve(previous)
      .then(async () => {
        if (!run.signal.aborted) {
          await Promise.race([run.finished, this.execute(run, req, grant)])
        }
      })
      .catch(() => {
        // 清理或持久化失败时禁止重试原请求。落库失败的运行已转为未知。
        if (active(run.snapshot.state)) {
          run.stop(this.options.stopMs ?? 10_000)
        }
      })
      .finally(() => {
        if (group) {
          this.groupCount--
        }
        this.forget(run)
        if (group && this.groups.get(group) === tail) {
          this.groups.delete(group)
        }
      })
    if (group) {
      this.groups.set(group, tail)
    }
    return current
  }
  private forget(run: Run) {
    // 日志长期可查，私有结果只留短暂的进程内重连窗口。
    const runs = this.runs
    const id = run.snapshot.runId
    setTimeout(() => runs.delete(id), 60_000).unref()
  }
  private async execute(run: Run, req: Task, grant: Access) {
    const { ctx, signal } = run
    const { runId } = run.snapshot
    let lease: WorkspaceLease | undefined
    const validate = async () => {
      signal.throwIfAborted()
      if (accessKey(await this.resolve(ctx, req)) !== run.access) {
        denied()
      }
      signal.throwIfAborted()
    }
    const control = { runId, signal, validate }
    const ask = async (prompt: Parameters<Run['ask']>[0]) => {
      await validate()
      const approved = await run.ask(prompt, this.options.approvalMs ?? 180_000, (request) => {
        if (ctx.entry === 'group' || (ctx.entry === 'local' && this.options.notifyOwner)) {
          if (!this.options.notifyOwner || !this.options.isOwner) {
            denied()
          }
          this.options.notifyOwner(runId, { ...ctx }, request)
        }
      })
      await validate()
      return approved
    }
    try {
      signal.throwIfAborted()
      if (grant.mode === 'local') {
        const owner = { instanceId: grant.agent.agentRef, runId }
        const lock = this.options.workspaces
        if (!lock) {
          denied()
        }
        lease =
          ctx.entry === 'phone'
            ? lock.tryAcquire(grant.root, owner)
            : await lock.acquire(grant.root, signal, owner)
        if (!lease) {
          run.publish('rejected', undefined, 'WORKSPACE_BUSY')
          return
        }
        // 永不返回的驱动也需要在取消超时后转入可由本机核对的隔离状态。
        const held = lease
        void run.finished
          .then(() => {
            if (run.started && run.snapshot.state === 'unknown') {
              held.quarantine()
            }
          })
          .catch(() => {
            // 未能登记隔离时仍保留原占用；不能以超时为由释放。
          })
      }
      await validate()
      run.publish('starting')
      run.publish('running')
      if ('purpose' in req && grant.mode === 'analysis') {
        run.markDispatched()
        const result = await this.options.isolated!(
          {
            ...control,
            agentRef: grant.agent.agentRef,
            req,
          },
          ctx
        )
        await validate()
        const checked = req.purpose === 'intent' ? decision.parse(result) : analysis.parse(result)
        run.publish('completed', { kind: 'analysis', result: checked })
        return
      }
      let result: DriverResult
      if ('target' in req && req.target === 'remoteText' && grant.mode === 'remoteText') {
        if (
          !(await ask({ action: 'outboundText', text: req.text, destination: grant.destination }))
        ) {
          run.publish('rejected', undefined, 'OUTBOUND_DENIED')
          return
        }
        run.markDispatched()
        result = await this.options.remote!({
          ...control,
          access: grant,
          ownerKey: ownerKey(ctx),
          requestKey: digest([ownerKey(ctx), req.requestId]),
          text: req.text,
          continuationRef: req.continuationRef,
        })
      } else if (
        'target' in req &&
        req.target === 'local' &&
        grant.mode === 'local' &&
        grant.agent.kind !== 'a2a'
      ) {
        const driver = this.options.drivers[grant.agent.kind]!
        const features = visibleAgent(ctx, grant.agent, grant.allowed).features
        run.markDispatched()
        result = await driver({
          ...control,
          ctx: executionContext.parse(ctx),
          req,
          access: { ...grant, root: lease!.path },
          emit: (text) => {
            if (features.includes('stream')) {
              run.delta(text)
            }
          },
          approve: (summary) =>
            features.includes('approval') &&
            summary.trim() &&
            summary.length <= 8192 &&
            (ctx.entry !== 'phone' || visible(summary, 8192) === summary)
              ? ask({ action: 'tool', summary })
              : Promise.resolve(false),
        })
      } else {
        denied()
      }
      const checked = driverResult.parse(result)
      if (signal.aborted) {
        run.publish(checked.state === 'cancelled' ? 'cancelled' : 'unknown')
        return
      }
      await validate()
      if (run.prompt) {
        throw Error('审批尚未结束')
      }
      const reply = checked.answer
      if (reply && (checked.state === 'completed' || checked.state === 'inputRequired')) {
        run.publish(checked.state, { kind: 'result', ...reply })
      } else {
        run.publish(checked.state)
      }
    } catch (error) {
      const code = signal.aborted ? undefined : runErrorCode(error)
      if (grant.mode === 'analysis') {
        run.publish(signal.aborted ? 'cancelled' : 'failed', undefined, code ?? 'ANALYSIS')
      } else if (run.started) {
        run.publish('unknown', undefined, 'NOT_CONFIRMED')
      } else {
        run.publish(signal.aborted ? 'cancelled' : 'rejected', undefined, code ?? 'UNAVAILABLE')
      }
    } finally {
      if (run.snapshot.state === 'unknown' && run.started) {
        lease?.quarantine()
      } else {
        lease?.release()
      }
    }
  }
  private async lookup(context: TrustedContext, id: string) {
    const ctx = trustedContext.parse(context)
    const row = this.options.journal.lookup(ctx, id)
    if (!(await this.options.authorize(ctx)).some((grant) => accessKey(grant) === row.access)) {
      denied()
    }
    return this.options.journal.lookup(ctx, id)
  }
  private latest(saved: Run['snapshot']) {
    const memory = this.runs.get(saved.runId)?.snapshot
    return memory && memory.seq > saved.seq ? memory : saved
  }
  async read(ctx: TrustedContext, id: string) {
    return this.latest(snapshot(await this.lookup(ctx, id)))
  }
  async *events(context: TrustedContext, id: string, after: number): AsyncIterable<RunEvent> {
    const ctx = trustedContext.parse(context)
    const current = await this.read(ctx, id)
    z.number().int().nonnegative().max(current.seq).parse(after)
    const run = this.runs.get(id)
    if (!run) {
      if (current.seq > after) {
        yield { ...current, kind: 'state' }
      }
      return
    }
    for await (const event of run.stream(after)) {
      await this.lookup(ctx, id)
      if (
        event.kind === 'approval' &&
        (ctx.entry === 'group' || event.approvalId !== run.prompt?.approvalId)
      ) {
        yield { runId: id, seq: event.seq, state: event.state, kind: 'state' }
      } else {
        yield event
      }
    }
  }
  async decide(context: TrustedContext, id: string, approvalId: string, choice: Decision) {
    const ctx = trustedContext.parse(context)
    const run = this.runs.get(id)
    if (!run || (choice !== 'allowOnce' && choice !== 'deny')) {
      denied()
    }
    if (run.ctx.entry === 'group') {
      if (ctx.entry !== 'local' || !this.options.isOwner?.(ctx, { ...run.ctx })) {
        denied()
      }
    } else if (ownerKey(run.ctx) !== ownerKey(ctx)) {
      denied()
    }
    await this.lookup(run.ctx, id)
    if (run.ctx.entry === 'group' && !this.options.isOwner?.(ctx, { ...run.ctx })) {
      denied()
    }
    run.answer(approvalId, choice === 'allowOnce')
    return run.snapshot
  }
  async cancel(ctx: TrustedContext, id: string) {
    const current = await this.read(ctx, id)
    const run = this.runs.get(id)
    if (!run) {
      return current
    }
    run.stop(this.options.stopMs ?? 10_000)
    return run.snapshot
  }
  // 只由本机设置、授权撤回和宿主关闭流程调用。
  revoke(matches: (ctx: Readonly<TrustedContext>) => boolean) {
    for (const [ctx, pending] of this.pending) {
      if (matches({ ...ctx })) {
        pending.abort()
      }
    }
    for (const run of this.runs.values()) {
      if (active(run.snapshot.state) && matches({ ...run.ctx })) {
        run.stop(this.options.stopMs ?? 10_000)
      }
    }
  }
  async drain() {
    await Promise.all([...this.runs.values()].map((run) => run.finished))
  }
}
