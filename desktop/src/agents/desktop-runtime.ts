import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { Cipher } from '../tasks/store'
import type { History } from '../history'
import type { Rooms } from '../room-store'
import type { AutoInput } from '../protocol'
import type { NetworkProvider } from '../codex-network'
import type { ProxyChoice, ProxyAgent } from '../proxy-address'
import { programNetwork, programProxy, proxySchema, type AutoProxy } from './proxy'
import { claudeGateway } from './adapters/claude-gateway'
import { openCodeOrigin } from './adapters/opencode'
import { loadPolicy } from '../a2a/policy'
import { createRemoteAuth, type BoundRemote } from './a2a/auth'
import { A2ATextClient } from './a2a/client'
import { createRemoteRuntime } from './a2a/runtime'
import { createA2ADriver } from './adapters/a2a'
import { createProgramDrivers } from './adapters/programs'
import { createDshAdapter } from './adapters/dsh'
import { SessionBindings } from './bindings'
import type { ExecutionContext, TrustedContext, Feature } from './contracts'
import { DiscoveryError } from './discovery'
import { desktopFiles } from './desktop-files'
import { desktopStore, directoryKey } from './desktop-store'
import { createGroupAccess } from './group-access'
import { manageGroups } from './group-management'
import { createGroupRouter } from './group-router'
import { RunJournal, digest, ownerKey } from './journal'
import { AgentLedger } from './ledger'
import { PhoneAgents, type phoneWorkspaces } from './phone'
import { GroupPolicyStore, localTarget } from './policy'
import { createAgentRegistry, encryptedRegistry } from './registry'
import { UnifiedAgentService, type Access, type RemoteInput, type DriverResult } from './service'
import { withReadTools } from './read-mcp'
import { agentRollout } from './rollout'
import { active } from './runs'
import { createWorkspaceLock } from './workspace-lock'

export type DesktopOptions = {
  rollout?: ReturnType<typeof agentRollout>
  data: string
  principal: string
  codexHome: string
  publish?: import('../pwa/agent-bridge').PublishHandler
  trustBuiltin?: (kind: 'codex' | 'dsh', file: string) => Promise<boolean>
  locateCodex: () => Promise<string>
  network: NetworkProvider
  desktopProxy?: {
    read(agent: ProxyAgent): ProxyChoice
    save(agent: ProxyAgent, choice: ProxyChoice): void
    auto: AutoProxy
    resolveProxy?(url: string): Promise<string>
  }
  localDsh: Parameters<typeof createDshAdapter>[0]['resolve']
  history: History
  rooms: Rooms
  codec: () => Cipher
  write: (path: string, content: string) => void
  enabled: () => boolean
  inboundRunning?: () => boolean
  connected: (room: string) => boolean
  invalidate: (room: string, principal?: string) => void
  accepted: (q: AutoInput) => void
  changed: (approval?: boolean) => void
  confirm: (title: string, detail: string) => Promise<boolean>
  choose: (target: 'program' | 'workspace') => Promise<string | undefined>
  workspaces: ReturnType<typeof phoneWorkspaces>
}
const remoteFeatures: Feature[] = [
  'start',
  'remoteText',
  'outboundConfirm',
  'cancel',
  'taskQuery',
  'supplement',
]
export function desktopRuntime(o: DesktopOptions) {
  const { rooms, history, codec: vault } = o
  const rollout = o.rollout ?? agentRollout()
  const owner: ExecutionContext = {
    entry: 'local',
    principal: o.principal,
    scopeId: 'settings',
    grantRevision: 1,
  }
  const isOwner = (ctx: TrustedContext) => ownerKey(ctx) === ownerKey(owner)
  const storage = encryptedRegistry(join(o.data, 'agents.v1.dat'), vault, o.write)
  const store = desktopStore(join(o.data, 'agents.sqlite'), vault)
  const { db } = store
  const journal = new RunJournal(db)
  journal.recoverInterrupted()
  const policy = new GroupPolicyStore(db, vault, rooms)
  const sessions = new SessionBindings(db, vault)
  const ledger = new AgentLedger(
    db,
    vault,
    (ctx) => {
      if (ctx.entry === 'group') {
        return (
          (rooms.list().find((r) => r.id === ctx.scopeId)?.title ?? '群聊') + ' · ' + ctx.principal
        )
      }
      return ctx.entry === 'phone' ? '配对手机' : '本机试运行'
    },
    o.changed
  )
  const auth = createRemoteAuth({
    db,
    vault,
    resolveProxy: o.desktopProxy?.resolveProxy,
    authorizeSettings: isOwner,
    inboundDigests: () => loadPolicy(history.incomingStore()).callers.map((c) => c.digest),
  })
  const remote = createRemoteRuntime({
    db,
    vault,
    auth,
    async authorize(scope, operation) {
      if (operation === 'send' && !store.outbound()) {
        return
      }
      const row = ledger.byOwner(scope.ownerKey)
      if (
        row &&
        (await authorize(row.ctx, operation === 'control')).some(
          (a) =>
            a.mode === 'remoteText' &&
            a.identity === scope.identity &&
            a.agent.agentRef === scope.agentRef
        )
      ) {
        return registry.resolve(row.ctx, scope.agentRef)
      }
    },
  })
  const binaries = {
    codex: o.locateCodex,
    dsh: async () => {
      const runtime = await o.localDsh()
      if (!runtime) {
        throw new DiscoveryError('missing')
      }
      return runtime.binary
    },
  }
  async function dshFingerprint(root: string) {
    const runtime = await o.localDsh()
    const listed = await runtime?.catalog.list()
    return listed?.projects.find((p) => p.roots[0] === root)?.fingerprint
  }
  function image(ctx: TrustedContext, requestId: string, ref: string) {
    if (ctx.entry === 'group' && requestId === ref) {
      const item = history.get(ctx.scopeId, ref)
      if (
        item?.type === 'task' &&
        !item.sample &&
        !item.cancelled &&
        !item.mine &&
        !item.result &&
        item.peer === ctx.principal
      ) {
        return item.image
      }
    }
  }
  let registry: ReturnType<typeof createAgentRegistry>
  let router: ReturnType<typeof createGroupRouter>
  const programs = createProgramDrivers({
    restrictedTrial: (ctx) => !!trials.get(ownerKey(ctx))?.validate,
    resolve: (ctx, ref) => registry.resolve(ctx, ref),
    codexHome: o.codexHome,
    desktopFiles: desktopFiles(db, vault, o.codexHome),
    programs: binaries,
    desktopVerified: true,
    textWorkspace(ref) {
      const root = store.workspace(ref)
      return root && directoryKey(root)
    },
    async network(ref, agentRef) {
      const { definition } = entry(agentRef)
      if (definition.source === 'desktop' && definition.kind === 'codex') {
        return o.network()
      }
      if (
        definition.source === 'remote' ||
        definition.source === 'desktop' ||
        definition.networkRef !== 'direct' ||
        ref !== 'direct'
      ) {
        throw Error('请为此程序单独选择网络代理')
      }
      const choice = definition.proxy ?? { mode: 'off' }
      let target: string | undefined
      if (choice.mode === 'auto') {
        if (definition.kind === 'claude') {
          const gateway = claudeGateway(homedir())
          target = new URL(gateway?.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').origin
        } else if (definition.source === 'opencode') {
          target = openCodeOrigin(homedir())
        }
      }
      return programNetwork(choice, o.desktopProxy?.auto, target)
    },
    image: async (input, ref) => image(ledger.lookup(input.runId).ctx, input.req.requestId, ref),
    async nativeSession({ ctx, req, access }, ref) {
      if (ctx.entry === 'phone') {
        return phones.session(ctx, req, access)?.threadId
      }
      if (ctx.entry === 'group') {
        return sessions.lookup(ctx, policy.grant(ctx), ref)?.native?.threadId
      }
    },
    async saveNativeSession(input, threadId) {
      if (input.ctx.entry === 'phone') {
        return phones.completed(input.ctx, input.req, input.access, { threadId })
      }
      const turn = router.turn(input.ctx, input.req.requestId)
      if (turn) {
        turn.completed = { threadId }
      }
    },
    async session(input, ref) {
      const { ctx } = input
      const native =
        ctx.entry === 'phone'
          ? phones.session(ctx, input.req, input.access)
          : sessions.lookup(ctx, policy.grant(ctx), ref)?.native
      if (native?.turnId) {
        return { threadId: native.threadId, turnId: native.turnId }
      }
    },
    async completed(input, target) {
      if (input.ctx.entry === 'phone') {
        return phones.completed(input.ctx, input.req, input.access, target)
      }
      const turn = router.turn(input.ctx, input.req.requestId)
      if (turn) {
        turn.completed = target
      }
    },
  })
  registry = createAgentRegistry({
    programs: binaries,
    storage,
    trustBuiltin: o.trustBuiltin,
    authorizeSettings: isOwner,
    onUnavailable: retryLater,
    onDesktopChanged(ref) {
      if (!closed) {
        programs.forget(ref)
        disable(ref)
        o.changed()
      }
    },
    drivers: {
      ...programs.drivers,
      a2a: remote.registration,
      dsh: {
        async inspect(target) {
          const runtime = await o.localDsh()
          if (!runtime || runtime.binary !== target.program?.executable) {
            throw Error('DeepSeek Harness 已变化')
          }
          const accountRef = digest(
            runtime.catalog.accountOwner?.() ?? (await runtime.catalog.list()).owner
          )
          const choice = o.desktopProxy?.read('dsh')
          return {
            accountRef,
            version: 'DSH',
            fingerprint: digest([
              accountRef,
              target.program.digest,
              runtime.home,
              ...(choice && choice.mode !== 'off' ? [choice] : []),
            ]),
          }
        },
        async probe() {
          return { features: ['start', 'approval', 'cancel'], delegationVerified: true }
        },
      },
    },
    async confirm(target) {
      if (target.definition.source === 'remote') {
        return true
      }
      if (!rollout.programs && target.definition.source !== 'desktop') {
        return false
      }
      return o.confirm(
        '检测 ' + target.definition.label + '？',
        [
          target.program?.executable,
          JSON.stringify(target.program?.args),
          '请确认程序来源可信。检测会在临时目录启动程序并核对协议。',
        ].join('\n')
      )
    },
  })
  const { settings } = registry
  const entries = () => settings.list(owner)
  if (!entries().length) {
    settings.register(owner, {
      kind: 'codex',
      source: 'desktop',
      label: 'Codex',
      networkRef: 'codex',
    })
    settings.register(owner, {
      kind: 'dsh',
      source: 'desktop',
      label: 'DeepSeek Harness',
      networkRef: 'direct',
    })
  }
  // 旧版独立程序可引用桌面 Codex 的配置。只复制可独立表达的选择，不能把桌面账号
  // 的自动代理、认证信息或读取失败降级为直连。未迁移的登记保留，等待主人明确选择。
  for (const { agentRef, definition } of entries()) {
    if (
      definition.source === 'remote' ||
      definition.source === 'desktop' ||
      definition.networkRef !== 'codex'
    ) {
      continue
    }
    let migrated = false
    try {
      const choice = proxySchema.parse(o.desktopProxy?.read('codex'))
      if (choice.mode !== 'auto') {
        const proxy = programProxy(choice)
        settings.update(owner, agentRef, { ...definition, networkRef: 'direct', proxy })
        migrated = true
      }
    } catch {
      // 文件损坏或代理不支持时保留待确认状态。
    }
    if (!migrated) {
      // 记录一次性迁移结果。以后修改桌面代理也不得使此实例重新跟随。
      settings.update(owner, agentRef, { ...definition, networkRef: 'pending-proxy' })
    }
    policy.disableAgent(agentRef)
  }
  // 远程服务仍按原有验证流程启动。内置程序独立复检，不阻塞设置页。
  const known = entries().filter(
    (row) =>
      row.enabled &&
      row.definition.source === 'remote' &&
      auth.read(row.definition.bindingRef).status === 'verified'
  )
  const startup = Promise.allSettled(known.map((row) => settings.probe(owner, row.agentRef))).then(
    () => {
      if (known.length && !closed) {
        o.changed()
      }
    }
  )
  function entry(ref: string) {
    const row = entries().find((row) => row.agentRef === ref)
    if (!row) {
      throw Error('Agent 已移除')
    }
    return row
  }
  const groupAccess = createGroupAccess({
    store: policy,
    registry,
    sessions,
    dshFingerprint,
    destination: remote.destination,
    validateImage: (ctx, id, ref) => !!image(ctx, id, ref),
    validateContinuation: (_ctx, req, _target, scope, key) =>
      remote.client.canContinue(scope, req.continuationRef!, key),
  })
  const trials = new Map<
    string,
    {
      agentRef: string
      root: string
      key: string
      disposable: boolean
      validate?: () => void
      phase?: (step: 'approval' | 'analyzing') => void
    }
  >()
  let scratch: ReturnType<typeof createWorkspaceLock> | undefined
  const pending = new Map<string, BoundRemote>()
  const finishing = new Map<string, (unknown: boolean, answer?: string) => void>()
  let closed = false
  const stopping = new AbortController()
  const checks = new Map<string, Promise<void>>()
  const retries = new Map<string, ReturnType<typeof setTimeout>>()
  function retryLater(ref: string) {
    if (closed || retries.has(ref)) {
      return
    }
    const timer = setTimeout(() => {
      retries.delete(ref)
      void reconnect(ref)
    }, 30000)
    timer.unref()
    retries.set(ref, timer)
    o.changed()
  }
  function checkNewBuiltin(ref: string) {
    const row = entry(ref)
    if (
      o.trustBuiltin &&
      row.enabled &&
      row.definition.source === 'desktop' &&
      row.status === 'pending'
    ) {
      void reconnect(ref, true)
    }
  }
  function reconnect(ref: string, discovery = false) {
    const running = checks.get(ref)
    if (
      running ||
      closed ||
      (!discovery && !entries().some((a) => a.agentRef === ref && a.recoverable))
    ) {
      return running
    }
    clearTimeout(retries.get(ref))
    retries.delete(ref)
    const revision = entry(ref).revision
    const check = settings
      .probe(owner, ref, stopping.signal, discovery)
      .then((result) => {
        if (!closed && result.revision !== revision) {
          disable(ref)
        }
        if (!result.canDelegate) {
          programs.forget(ref)
        }
      })
      .catch(() => {
        // 停用或关闭会取消握手。不得用迟到的结果覆盖新的设置。
      })
      .finally(() => {
        checks.delete(ref)
        if (!closed) {
          o.changed()
        }
      })
    checks.set(ref, check)
    return check
  }
  function remoteAccess(row: ReturnType<typeof entry>, bound: BoundRemote): Access {
    const {
      agentRef,
      revision,
      definition: { label },
    } = row
    return {
      mode: 'remoteText',
      agent: { agentRef, label, kind: 'a2a', features: remoteFeatures },
      allowed: remoteFeatures,
      identity: digest([
        agentRef,
        revision,
        bound.agentRef,
        bound.credentialRevision,
        bound.endpointRevision,
        bound.discovery.bindingDigest,
      ]),
      destination: label + ' · ' + new URL(bound.discovery.endpoint).origin,
    }
  }
  async function authorize(ctx: TrustedContext, control = false): Promise<Access[]> {
    if (closed) {
      return []
    }
    if (ctx.entry === 'group') {
      const grants = control || o.connected(ctx.scopeId) ? await groupAccess.authorize(ctx) : []
      // 可写授权还附带一项意图分析。停用时要整体拦截已排队的请求，避免先向模型发送正文。
      if (!rollout.writes && grants.some((grant) => grant.mode === 'local')) {
        return []
      }
      return grants.filter((a) => a.mode !== 'remoteText' || control || store.outbound())
    }
    if (ctx.entry === 'phone') {
      return rollout.phone ? phones.authorize(ctx, control) : []
    }
    if (ctx.entry !== 'local' || ctx.principal !== owner.principal) {
      return []
    }
    const trial = trials.get(ownerKey(ctx))
    const row = entry(trial?.agentRef ?? ctx.scopeId)
    if (!row.enabled || row.revision !== ctx.grantRevision) {
      return []
    }
    const { definition, agentRef } = row
    if (definition.source === 'remote') {
      if (!control && !store.outbound()) {
        return []
      }
      const bound = auth.read(definition.bindingRef)
      const first = pending.get(ownerKey(ctx))
      if (
        first &&
        first.agentRef === bound.agentRef &&
        first.credentialRevision === bound.credentialRevision &&
        ['pending', 'verified'].includes(bound.status)
      ) {
        return [remoteAccess(row, bound)]
      }
      return bound.status === 'verified' && (await registry.resolve(ctx, agentRef))
        ? [remoteAccess(row, bound)]
        : []
    }
    if (!rollout.writes) {
      return []
    }
    trial?.validate?.()
    const agent = await registry.resolve(ctx, agentRef)
    if (!agent || !trial || directoryKey(trial.root) !== trial.key) {
      return []
    }
    const fp = agent.kind === 'dsh' ? await dshFingerprint(trial.root) : undefined
    const target = localTarget(agent, trial.root, fp)
    return [
      {
        mode: 'local',
        agent,
        identity: digest(target),
        root: trial.root,
        workspaceRef: target.workspaceRef,
        dshFingerprint: fp,
        allowed: agent.features,
      },
    ]
  }
  async function runRemote(input: RemoteInput): Promise<DriverResult> {
    const bound = pending.get(input.ownerKey)
    if (!bound) {
      return remote.run(input)
    }
    let result: DriverResult = { state: 'unknown' }
    try {
      await auth.trial(
        owner,
        bound,
        async () => {
          await input.validate()
          return store.outbound() && !input.signal.aborted
        },
        async (fetchImpl) => {
          const client = new A2ATextClient({
            db,
            vault,
            connect: () => ({
              agentRef: input.access.agent.agentRef,
              discovery: bound.discovery,
              endpointRevision: bound.endpointRevision,
              credentialRevision: bound.credentialRevision,
              fetchImpl,
            }),
          })
          result = await createA2ADriver(client)(input)
          return result.state === 'completed' || result.state === 'inputRequired'
        }
      )
    } catch {
      if (['completed', 'inputRequired'].includes(result.state)) {
        return { state: 'unknown' }
      }
    }
    return result
  }
  const phones = new PhoneAgents({
    publish: o.publish,
    db: () => db,
    vault,
    service: () => service,
    async targets(control = false) {
      if (!rollout.phone) {
        return []
      }
      await startup
      const targets: { access: Access; workspaceLabel?: string }[] = []
      for (const row of entries()) {
        if (!row.canDelegate || row.definition.source === 'desktop') {
          continue
        }
        try {
          const agent = await registry.resolve({ ...owner, entry: 'phone' }, row.agentRef)
          if (!agent) {
            continue
          }
          if (row.definition.source === 'remote') {
            const bound = auth.read(row.definition.bindingRef)
            if ((control || store.outbound()) && bound.status === 'verified') {
              targets.push({ access: remoteAccess(row, bound) })
            }
          } else if (
            rollout.writes &&
            (agent.kind === 'claude' ||
              agent.kind === 'acp' ||
              (agent.kind === 'codex' && agent.source === 'cli'))
          ) {
            const root = store.workspace(agent.agentRef)
            if (root) {
              const target = localTarget(agent, root)
              targets.push({
                access: {
                  mode: 'local',
                  agent,
                  allowed: agent.features,
                  identity: digest(target),
                  root,
                  workspaceRef: target.workspaceRef,
                },
                workspaceLabel: basename(root),
              })
            }
          }
        } catch {
          // 单个失效实例不影响其他已授权的手机目标。
        }
      }
      return targets
    },
    async remoteStatus(ctx, access, runId, action) {
      const scope = {
        ownerKey: ownerKey(ctx),
        identity: access.identity,
        agentRef: access.agent.agentRef,
      }
      if (action === 'query') {
        return remote.client.get(scope, runId)
      }
      if (action === 'cancel') {
        return remote.client.cancel(scope, runId)
      }
      return remote.client.status(scope, runId)
    },
  })
  const service: UnifiedAgentService = new UnifiedAgentService({
    authorize,
    journal,
    workspaces: {
      tryAcquire: o.workspaces.tryAcquire,
      acquire(path, signal, owner) {
        // 仅桌面端为本次试运行新建的空目录使用独立锁。用户选择的项目仍与手机共用锁。
        for (const trial of trials.values()) {
          if (trial.disposable && trial.root === path && directoryKey(trial.root) === trial.key) {
            scratch ??= createWorkspaceLock(join(o.data, 'scratch-coordination'))
            return scratch.acquire(path, signal, owner)
          }
        }
        return o.workspaces.acquire(path, signal, owner)
      },
    },
    isOwner,
    async validateRefs(ctx, req, access) {
      if (ctx.entry === 'group') {
        return groupAccess.validateRefs(ctx, req, access)
      }
      if (ctx.entry === 'phone' && 'target' in req && req.target === 'local') {
        return !!req.sessionRef && !req.imageRef && !!phones.session(ctx, req, access)
      }
      if (
        'target' in req &&
        req.target === 'remoteText' &&
        req.continuationRef &&
        access.mode === 'remoteText'
      ) {
        const key = ownerKey(ctx)
        return remote.client.canContinue(
          { ownerKey: key, agentRef: req.agentRef, identity: access.identity },
          req.continuationRef,
          digest([key, req.requestId])
        )
      }
      return false
    },
    reserve(ctx, id) {
      if (ctx.entry === 'group') {
        rooms.reserveAgent(ctx.scopeId, ctx.principal, id)
      }
    },
    onRun: ledger.register,
    onEvent(ctx, event) {
      if (ctx.entry === 'local' && (event.state === 'approval' || event.state === 'running')) {
        trials.get(ownerKey(ctx))?.phase?.(event.state === 'approval' ? 'approval' : 'analyzing')
      }
      if (ctx.entry === 'local' && !active(event.state)) {
        finishing.get(ownerKey(ctx))?.(
          event.state === 'unknown',
          event.kind === 'result' && event.state === 'completed' ? event.text : undefined
        )
      }
      ledger.event(ctx, event)
    },
    notifyOwner: (...args) => ledger.approval(...args),
    drivers: {
      codex: programs.run,
      claude: programs.run,
      acp: programs.run,
      dsh: (input) =>
        createDshAdapter({
          agentRef: input.req.agentRef,
          resolve: o.localDsh,
          history: async (job) => router.turn(job.ctx, job.req.requestId)?.history,
        }).run(input),
    },
    isolated: (input, ctx) => {
      if (ctx.entry === 'group') {
        const target = policy.grant(ctx)
        if (target.mode === 'groupRead' && target.mcp) {
          if (input.req.purpose === 'groupRead') {
            return withReadTools(
              o.codexHome,
              target.mcp,
              input.signal,
              input.validate,
              (readTools) => programs.analyze({ ...input, readTools })
            )
          }
          if (input.req.purpose === 'intent') {
            return programs.analyze({ ...input, canQuery: true })
          }
        }
      }
      return programs.analyze(input)
    },
    remote: runRemote,
  })
  router = createGroupRouter({
    policy,
    sessions,
    history,
    ledger,
    service,
    client: remote.client,
    connected: o.connected,
    accepted: o.accepted,
    async reconnect(ref) {
      await reconnect(ref)
      return entry(ref).canDelegate
    },
  })
  function revokeRoom(id: string, principal?: string) {
    service.revoke(
      (ctx) =>
        ctx.entry === 'group' && ctx.scopeId === id && (!principal || ctx.principal === principal)
    )
  }
  function invalidate(id: string, principal?: string) {
    revokeRoom(id, principal)
    o.invalidate(id, principal)
    if (policy.status(id) === 'active') {
      for (const member of policy.snapshot(id).members) {
        if (!principal || member.principal === principal) {
          sessions.invalidate({
            entry: 'group',
            scopeId: id,
            principal: member.principal,
            grantRevision: member.grantRevision,
          })
        }
      }
    }
  }
  function disable(ref: string) {
    service.revoke((ctx) => {
      if (ctx.entry === 'local') {
        return ctx.scopeId === ref || trials.get(ownerKey(ctx))?.agentRef === ref
      }
      return ledger.byOwner(ownerKey(ctx))?.agentRef === ref
    })
    for (const room of o.rooms.list()) {
      if (policy.status(room.id) === 'active') {
        for (const member of policy.snapshot(room.id).members) {
          if (member.target?.agent.agentRef === ref) {
            invalidate(room.id, member.principal)
          }
        }
      }
    }
    policy.disableAgent(ref)
  }
  const groups = manageGroups({
    rooms,
    policy,
    registry,
    owner,
    enabled: o.enabled,
    workspace: store.workspace,
    dshFingerprint,
    confirm: o.confirm,
    invalidate,
    outbound: store.outbound,
    writes: rollout.writes,
  })
  async function trial(
    agentRef: string,
    text: string,
    continuationRef?: string,
    project?: {
      root: string
      personal?: boolean
      phase?: (step: 'approval' | 'analyzing') => void
      validate: () => void
      signal?: AbortSignal
      complete?: (answer?: string) => void
    }
  ) {
    await reconnect(agentRef)
    project?.validate()
    const row = entry(agentRef)
    // 个人项目分开维护审批与取消，授权仍按真实工具和版本检查。
    const scopeId = project?.personal ? digest([agentRef, project.root]) : agentRef
    const ctx = { ...owner, scopeId, grantRevision: row.revision }
    const key = ownerKey(ctx)
    if (finishing.has(key)) {
      throw Error('该实例正在试运行')
    }
    // 确认和检测期间也占用实例，防止并发试运行替换工作目录。
    finishing.set(key, () => {})
    const { definition } = row
    let temporary: string | undefined
    function done() {
      finishing.delete(key)
      trials.delete(key)
      pending.delete(key)
      if (temporary) {
        const path = temporary
        setImmediate(() => {
          try {
            rmSync(path, { recursive: true, force: true })
          } catch {
            // 不因临时目录清理失败而丢失已经确认的执行结果。
          }
        })
      }
    }
    try {
      if (definition.source === 'remote') {
        const bound = auth.read(definition.bindingRef)
        if (bound.status === 'pending') {
          pending.set(key, bound)
        } else if (bound.status === 'verified' && !row.canDelegate) {
          await settings.probe(owner, agentRef)
        }
      } else {
        if (!rollout.writes) {
          throw Error('本机执行已暂停')
        }
        let root: string
        if (definition.kind === 'dsh' || programs.details(agentRef)?.qualification?.project) {
          if (project?.signal && !project.personal) {
            throw Error('群请求不能进入本地项目模式')
          }
          project?.phase?.('approval')
          const selected = project?.root ?? store.workspace(agentRef)
          if (
            !selected ||
            !(await o.confirm('在已授权的项目中试运行 ' + definition.label + '？', selected))
          ) {
            throw Error('请先选择并确认工作区')
          }
          project?.phase?.('analyzing')
          root = selected
        } else {
          root = temporary = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-trial-')))
        }
        project?.validate()
        trials.set(key, {
          agentRef,
          root,
          key: directoryKey(root),
          disposable: !!temporary,
          phase: project?.phase,
          validate: project?.validate,
        })
      }
      const [access] = await authorize(ctx)
      if (!access || access.mode === 'analysis') {
        throw Error('请先检测 Agent 并检查授权')
      }
      const req = { agentRef, text, requestId: randomUUID() }
      finishing.set(key, (unknown, answer) => {
        project?.complete?.(answer)
        const bound = pending.get(key)
        if (unknown) {
          temporary = undefined
        }
        done()
        if (
          bound &&
          !closed &&
          auth.read(bound.agentRef).status === 'verified' &&
          entry(agentRef).revision === row.revision
        ) {
          void settings
            .probe(owner, agentRef)
            .then(() => o.changed())
            .catch(() => {})
        }
      })
      project?.validate()
      const initial = await service.run(
        ctx,
        access.mode === 'remoteText'
          ? { ...req, target: 'remoteText', continuationRef }
          : { ...req, target: 'local', workspaceRef: access.workspaceRef }
      )
      return { ctx, initial }
    } catch (error) {
      done()
      throw error
    }
  }
  for (const row of entries()) {
    if (row.recoverable) {
      void reconnect(row.agentRef)
    } else if (row.revision === 1) {
      checkNewBuiltin(row.agentRef)
    }
  }
  return {
    // 接受群内文字需由本机用户逐次确认。使用已有的本机运行、撤销、临时目录和结果通道。
    async reviewedText(
      ref: string,
      text: string,
      signal: AbortSignal,
      validate: () => void,
      personalRoot?: string,
      phase?: (step: 'approval' | 'analyzing') => void
    ) {
      let finish!: (answer?: string) => void
      const output = new Promise<string | undefined>((resolve) => {
        finish = resolve
      })
      const { ctx } = await trial(ref, text, undefined, {
        root: personalRoot ?? '',
        personal: !!personalRoot,
        phase,
        signal,
        validate,
        complete: finish,
      })
      const key = ownerKey(ctx)
      const stop = () => {
        finish()
        if (trials.get(key)?.validate === validate) {
          service.revoke((current) => ownerKey(current) === key)
        }
      }
      signal.addEventListener('abort', stop, { once: true })
      try {
        if (signal.aborted) {
          stop()
          signal.throwIfAborted()
        }
        const answer = await output
        signal.throwIfAborted()
        validate()
        if (!answer) {
          throw Error('没有可公开的答复')
        }
        return answer
      } finally {
        signal.removeEventListener('abort', stop)
      }
    },
    async checkReader() {
      const row = entries().find(
        (a) => a.definition.source === 'desktop' && a.definition.kind === 'codex' && a.canDelegate
      )
      if (row) {
        const ctx = { ...owner, entry: 'board' as const }
        const checked = await registry.resolve(ctx, row.agentRef)
        return !!checked?.features.includes('isolatedAnalysis')
      }
      return false
    },
    checkNewBuiltin,
    waitForCheck: (ref: string) => checks.get(ref),
    owner,
    rollout,
    settings,
    entries,
    entry,
    programs,
    auth,
    remote,
    store,
    service,
    ledger,
    groups,
    policy,
    phones,
    router,
    revokeRoom,
    invalidate,
    disable,
    trial,
    startup,
    async close() {
      closed = true
      stopping.abort()
      for (const timer of retries.values()) {
        clearTimeout(timer)
      }
      phones.close()
      service.revoke(() => true)
      await Promise.allSettled([startup, ...checks.values()])
      await service.drain()
      db.close()
    },
  }
}
