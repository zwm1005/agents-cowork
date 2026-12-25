import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { OnStage } from '../../tasks/activity'
import { canStart, visibleAgent } from '../capabilities'
import type { Feature, TrustedContext } from '../contracts'
import {
  createProgramDiscovery,
  DiscoveryError,
  type DesktopPrograms,
  type ProbeEnvironment,
} from '../discovery'
import type { ProbeTarget, RegistryDriver, ResolvedAgent } from '../registry'
import type { AnalysisInput, DriverResult, LocalInput } from '../service'
import { probeAcp, runAcp } from './acp'
import { openCodeAccount, runOpenCodeText } from './opencode'
import { probeClaude, runClaude } from './claude'
import { claudeSnapshot } from './claude-identity'
import { createCodexProgramAdapter, runCodexText } from './codex'
import { frame, id, stdio, type Handshake, type Launch, type TextRun } from './stdio'

type Kind = 'codex' | 'claude' | 'acp'
type CodexOptions = Parameters<typeof createCodexProgramAdapter>[0]
type Verification = {
  delegation: boolean
  fileApproval?: boolean
  resume?: boolean
}
export type ProgramOptions = Pick<CodexOptions, 'image' | 'session' | 'completed'> & {
  restrictedTrial?: (ctx: TrustedContext) => boolean
  resolve(ctx: TrustedContext, ref: string): Promise<ResolvedAgent | undefined>
  codexHome: string
  desktopFiles?: (ref: string) => Promise<{ login?: string; config?: string }>
  programs?: DesktopPrograms
  network?: (networkRef: string, agentRef: string) => Promise<NodeJS.ProcessEnv>
  desktopVerified?: boolean
  textWorkspace?: (agentRef: string) => string | undefined
  // 来自受信主进程的实测记录。验证绑定到程序摘要、版本、账号、网络策略及工作区边界。
  verified?: (target: ProbeTarget, handshake: Handshake) => Promise<Verification | undefined>
  account?: (target: ProbeTarget) => Promise<string>
  nativeSession?: (input: LocalInput, ref: string) => Promise<string | undefined>
  saveNativeSession?: (input: LocalInput, nativeId: string) => Promise<void>
}

const digest = (...values: unknown[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex')
function stamp(path: string) {
  const s = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  return s ? [s.dev, s.ino, s.size, s.ctimeNs].join(':') : undefined
}
function environment() {
  const home = homedir()
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    TMPDIR: tmpdir(),
    LANG: 'en_US.UTF-8',
  }
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot
    if (!root || !/^[a-z]:[\\/]/i.test(root)) {
      throw new DiscoveryError('invalidProgram')
    }
    Object.assign(env, {
      SystemRoot: root,
      WINDIR: root,
      USERPROFILE: home,
      APPDATA: process.env.APPDATA,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      TEMP: tmpdir(),
      TMP: tmpdir(),
      PATH: join(root, 'System32'),
    })
  }
  return env
}

// 仅握手，不读用户凭据、不启动线程、不发送问题。与现有 appRunner 使用相同的 stdio 入口。
export function probeCodex(launch: Launch) {
  return stdio<Handshake>(
    {
      ...launch,
      env: { ...launch.env, CODEX_HOME: launch.cwd },
      args: ['app-server', '--stdio'],
    },
    (io) => {
      io.send({
        id: 1,
        method: 'initialize',
        params: {
          clientInfo: { name: 'cowork', version: '1.0.0' },
          capabilities: { experimentalApi: true },
        },
      })
      return {
        message(data) {
          if (data.method && data.id === undefined) {
            return
          }
          if (data.id !== 1 || data.error || data.method) {
            throw new DiscoveryError('unsupportedVersion')
          }
          const agent = id.parse(frame.parse(data.result).userAgent)
          const version = agent.match(/\b\d+\.\d+\.\d+(?:[-.][\w.]+)?/)?.[0]
          if (!version) {
            throw new DiscoveryError('unsupportedVersion')
          }
          io.send({ method: 'initialized', params: {} })
          io.finish({ protocol: 'Codex App Server', version })
        },
      }
    }
  )
}

// 仅纳入通过真实程序隔离回归的原生构建。版本号或握手本身不足以授权。
function testedBuild(target: ProbeTarget, handshake: Handshake) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    return false
  }
  const { definition, program } = target
  const { protocol, version } = handshake
  if (definition.source === 'opencode') {
    return (
      protocol === 'ACP 1' &&
      version === '1.19.6' &&
      program?.sha256 === 'caf965f08f58574a79a9b5b579856d1cf443e8ed55d310e3529ddd5ae8cf5698'
    )
  }
  if (definition.source !== 'cli') {
    return false
  }
  if (definition.kind === 'claude') {
    return (
      protocol === 'Claude stream-json' &&
      version === '2.1.197' &&
      program?.sha256 === '8cc0c4d1e4eb1dca3b0cc92ab02ee3505de764e023f8c901761c167b72041fb8'
    )
  }
  return (
    protocol === 'Codex App Server' &&
    version === '0.179.0-alpha.5.1' &&
    program?.sha256 === '226621cc5defa64283db7e38f9dca4ce3a83fc0502101b30a6f17a95eef19991'
  )
}
type Ready = {
  claudeRoute?: ReturnType<typeof claudeSnapshot>['route']
  qualification?: { text: boolean; stop: boolean; project?: boolean }
  account?: string
  textOnly: boolean
  target: ProbeTarget
  kind: Kind
  networkDigest: string
  identity: Awaited<ReturnType<RegistryDriver['inspect']>>
  handshake: Handshake
  verification: Verification
}
export function createProgramDrivers(options: ProgramOptions) {
  const ready = new Map<string, Ready>()
  const discover = createProgramDiscovery(options.programs)
  const probes = { codex: probeCodex, claude: probeClaude, acp: probeAcp }
  async function network(target: ProbeTarget) {
    if (target.definition.kind === 'a2a') {
      throw new DiscoveryError('invalidProgram')
    }
    const settings = (await options.network?.(target.definition.networkRef, target.agentRef)) ?? {}
    const env: NodeJS.ProcessEnv = {}
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
      const value = settings[key] ?? settings[key.toLowerCase()]
      if (value !== undefined) {
        if (typeof value !== 'string' || /[\r\n\0]/.test(value)) {
          throw new DiscoveryError('invalidProgram')
        }
        env[key] = value
        if (target.definition.source !== 'desktop' && settings[key.toLowerCase()] !== undefined) {
          env[key.toLowerCase()] = value
        }
      }
    }
    return env
  }
  function scoped(target: ProbeTarget) {
    return (
      !!options.textWorkspace &&
      (target.definition.source === 'cli' || target.definition.source === 'opencode')
    )
  }
  function accountSnapshot(target: ProbeTarget) {
    if (target.definition.kind === 'claude') {
      const { accountRef, configRef, identified, route } = claudeSnapshot(homedir())
      return {
        owner: [accountRef, configRef],
        account: identified ? accountRef : undefined,
        claudeRoute: route,
      }
    }
    if (target.definition.source === 'opencode') {
      const account = openCodeAccount(homedir())
      return { owner: account, account }
    }
    const path = join(options.codexHome, 'auth.json')
    const owner = stamp(path)
    return {
      owner,
      account: lstatSync(path, { throwIfNoEntry: false })?.isFile() ? owner : undefined,
    }
  }
  async function inspect(target: ProbeTarget, route?: NodeJS.ProcessEnv) {
    const { agentRef, program, definition } = target
    if (!program || definition.kind === 'a2a' || definition.kind === 'dsh') {
      throw new DiscoveryError('invalidProgram')
    }
    const codex = definition.kind === 'codex'
    const home = codex ? options.codexHome : homedir()
    const accountFile = codex
      ? join(home, 'auth.json')
      : definition.kind === 'claude'
        ? join(home, '.claude', '.credentials.json')
        : join(home, '.local', 'share', 'opencode', 'auth.json')
    const keys =
      codex && definition.source === 'desktop' && options.desktopFiles
        ? await options.desktopFiles(agentRef)
        : undefined
    const owner =
      (await options.account?.(structuredClone(target))) ??
      (keys
        ? keys.login
        : scoped(target)
          ? accountSnapshot(target).owner
          : definition.source === 'qoder' || definition.source === 'workbuddy'
            ? digest('local-acp', definition.source, home)
            : stamp(accountFile))
    const accountRef = digest(agentRef, definition.kind, home, owner)
    const proxy = route ?? (await network(target))
    // 初次确认前不执行 --version。协议握手给出的展示版本由 details 提供。
    const version = 'build-' + program.digest.slice(0, 16)
    const fingerprint = digest(
      agentRef,
      definition.kind,
      definition.source,
      program,
      accountRef,
      definition.networkRef,
      ...(definition.source !== 'desktop' && definition.proxy ? [definition.proxy] : []),
      proxy,
      keys ? keys.config : codex ? stamp(join(home, 'config.toml')) : undefined,
      ...(scoped(target) && options.textWorkspace ? [options.textWorkspace(agentRef)] : [])
    )
    return { accountRef, version, fingerprint }
  }
  async function verifyProgram(target: ProbeTarget) {
    if (
      !target.program ||
      target.definition.kind === 'a2a' ||
      !isDeepStrictEqual(await discover(target.definition), target.program)
    ) {
      throw new DiscoveryError('changed')
    }
    return target.program
  }
  function driver(kind: Kind): RegistryDriver {
    return {
      inspect,
      async probe(candidate: ProbeTarget, env: ProbeEnvironment) {
        if (candidate.definition.kind !== kind) {
          throw new DiscoveryError('invalidProgram')
        }
        const target = structuredClone(candidate)
        const proxy = await network(target)
        const identity = await inspect(target, proxy)
        const program = await verifyProgram(target)
        env.signal.throwIfAborted()
        // 桌面账号自动代理中可能含认证信息，不带入探测目录。
        const handshake = await probes[kind]({
          ...env,
          ...program,
          env: target.definition.source === 'desktop' ? env.env : { ...env.env, ...proxy },
        })
        const trustedDesktop =
          kind === 'codex' &&
          target.definition.source === 'desktop' &&
          !!options.programs?.codex &&
          options.desktopVerified === true
        const checked = await options.verified?.(structuredClone(target), { ...handshake })
        const restricted = scoped(target)
        const previous = ready.get(target.agentRef)
        const snapshot = restricted ? accountSnapshot(target) : undefined
        const claudeRoute = snapshot && 'claudeRoute' in snapshot ? snapshot.claudeRoute : undefined
        const account = snapshot && testedBuild(target, handshake) ? snapshot.account : undefined
        let qualification: Ready['qualification']
        if (account && options.textWorkspace?.(target.agentRef)) {
          const old =
            previous?.identity.fingerprint === identity.fingerprint && previous.account === account
              ? previous.qualification
              : undefined
          qualification = { text: old?.text === true, stop: old?.stop === true }
          if (
            qualification.text &&
            qualification.stop &&
            kind !== 'acp' &&
            (kind === 'codex' || handshake.loadSession)
          ) {
            qualification.project = old?.project === true
          }
        }
        const project = qualification?.project === true
        const textOnly = restricted && !project
        const verification: Verification = {
          delegation: restricted
            ? !!(qualification?.text && qualification.stop)
            : trustedDesktop || checked?.delegation === true,
          fileApproval: restricted ? project : checked?.fileApproval === true,
          resume: restricted ? project : checked?.resume === true,
        }
        const features: Feature[] = textOnly ? ['start', 'cancel'] : ['start', 'cancel', 'approval']
        if (kind === 'codex') {
          if (trustedDesktop) {
            features.push('isolatedAnalysis')
          }
          if (!restricted && options.image) {
            features.push('image')
          }
          if (
            !textOnly &&
            (trustedDesktop || verification.resume) &&
            options.session &&
            options.completed
          ) {
            features.push('resume')
          }
        } else {
          features.push('stream')
          if (
            verification.resume &&
            handshake.loadSession &&
            options.nativeSession &&
            options.saveNativeSession
          ) {
            features.push('resume')
          }
        }
        env.signal.throwIfAborted()
        ready.set(target.agentRef, {
          target,
          kind,
          networkDigest: digest(proxy),
          identity,
          verification,
          handshake,
          textOnly,
          claudeRoute,
          qualification,
          account,
        })
        return {
          features,
          delegationVerified: verification.delegation,
          ...(textOnly && kind !== 'codex' ? { textOnly: true as const } : {}),
        }
      },
    }
  }
  const drivers = { codex: driver('codex'), claude: driver('claude'), acp: driver('acp') }
  // 自动路由可能在复检和启动的间隙切换。核对即将实际交给子进程的那一组值。
  async function launchNetwork(entry: Ready) {
    const proxy = await network(entry.target)
    if (entry !== ready.get(entry.target.agentRef) || digest(proxy) !== entry.networkDigest) {
      throw new DiscoveryError('changed')
    }
    return proxy
  }
  async function launchReady(entry: Ready, input: LocalInput | AnalysisInput) {
    const { target, identity } = entry
    await input.validate()
    if (
      entry !== ready.get(target.agentRef) ||
      !isDeepStrictEqual(await inspect(target), identity)
    ) {
      throw new DiscoveryError('changed')
    }
    const program = await verifyProgram(target)
    input.signal.throwIfAborted()
    return program
  }
  function codex(entry: Ready, input: LocalInput | AnalysisInput) {
    return createCodexProgramAdapter({
      agentRef: entry.target.agentRef,
      home: options.codexHome,
      project: entry.qualification?.project === true,
      locate: async () => (await launchReady(entry, input)).executable,
      network: () => launchNetwork(entry),
      environment: entry.target.definition.source === 'desktop' ? undefined : environment(),
      image: options.image,
      session: options.session,
      completed: options.completed,
    })
  }
  async function analyze(input: AnalysisInput, onStage?: OnStage) {
    const entry = ready.get(input.agentRef)
    if (
      !entry ||
      entry.kind !== 'codex' ||
      !entry.verification.delegation ||
      entry.target.definition.source !== 'desktop' ||
      !options.desktopVerified
    ) {
      throw Error('未验证的隔离分析实例')
    }
    return codex(entry, input).analyze(input, onStage)
  }
  async function run(input: LocalInput): Promise<DriverResult> {
    const { req, ctx, access } = input
    const entry = ready.get(req.agentRef)
    if (
      !entry ||
      access.agent.kind !== entry.kind ||
      req.workspaceRef !== access.workspaceRef ||
      !canStart(visibleAgent(ctx, access.agent, access.allowed), req)
    ) {
      return { state: 'rejected' }
    }
    const { target, kind, verification } = entry
    const live = await options.resolve(ctx, req.agentRef)
    if (
      !live ||
      live.agentRef !== req.agentRef ||
      live.kind !== kind ||
      live.source !== target.definition.source ||
      live.accountRef !== entry.identity.accountRef ||
      !canStart(live, req) ||
      (!verification.delegation && ctx.entry !== 'local')
    ) {
      return { state: 'rejected' }
    }
    const root = access.root
    if (
      !isAbsolute(root) ||
      realpathSync(root) !== root ||
      (!verification.delegation && readdirSync(root).length > 0)
    ) {
      return { state: 'rejected' }
    }
    if (entry.claudeRoute === 'invalid' || (entry.claudeRoute === 'gateway' && !entry.account)) {
      return { state: entry.claudeRoute === 'invalid' ? 'authRequired' : 'rejected' }
    }
    if (entry.textOnly) {
      if (!entry.account && target.definition.source === 'opencode') {
        return { state: testedBuild(target, entry.handshake) ? 'authRequired' : 'rejected' }
      }
      if (req.sessionRef || req.imageRef) {
        return { state: 'rejected' }
      }
      let started = false
      const onStart = () => {
        started = !input.signal.aborted
      }
      const result =
        kind === 'codex'
          ? await runCodexText(
              input,
              options.codexHome,
              async () => (await launchReady(entry, input)).executable,
              () => launchNetwork(entry),
              onStart
            )
          : await runText(entry, input, onStart)
      if (
        ctx.entry === 'local' &&
        started &&
        entry.qualification &&
        ready.get(req.agentRef) === entry
      ) {
        if (result.state === 'cancelled' && input.signal.aborted) {
          entry.qualification.stop = true
        } else if (result.state === 'completed' && result.answer?.outcome === 'answer') {
          await input.validate()
          entry.qualification.text = true
        }
      }
      return result
    }
    if (kind === 'codex') {
      return codex(entry, input).run(input)
    }
    if (entry.qualification?.project && !live.features.includes('approval')) {
      return { state: 'rejected' }
    }
    return runNative(entry, input)
  }
  async function runText(entry: Ready, input: LocalInput, started: () => void) {
    const root = realpathSync(await mkdtemp(join(tmpdir(), 'cowork-text-')))
    try {
      return await runNative(entry, { ...input, access: { ...input.access, root } }, started)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
  async function runNative(
    entry: Ready,
    input: LocalInput,
    started?: () => void
  ): Promise<DriverResult> {
    const {
      req,
      access: { root, agent: live },
    } = input
    const { target, verification, handshake, kind } = entry
    const resume = live.features.includes('resume') && verification.resume && handshake.loadSession
    const session =
      req.sessionRef && resume ? await options.nativeSession?.(input, req.sessionRef) : undefined
    if (req.imageRef || (req.sessionRef && !id.safeParse(session).success)) {
      return { state: 'rejected' }
    }
    const env = { ...environment(), ...(await launchNetwork(entry)) }
    if (target.definition.source === 'opencode') {
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
        permission: verification.fileApproval ? { '*': 'deny', edit: 'ask' } : { '*': 'deny' },
      })
    }
    const program = await launchReady(entry, input)
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(30 * 60000)])
    const turn: TextRun = {
      input,
      started,
      claudeAccount: kind === 'claude' ? entry.account : undefined,
      handshake,
      session,
      fileApproval: verification.fileApproval === true && live.features.includes('approval'),
      save: resume ? async (nativeId) => options.saveNativeSession!(input, nativeId) : undefined,
    }
    const launch = { ...program, cwd: root, env, signal }
    if (target.definition.source === 'opencode' && entry.account) {
      return runOpenCodeText(launch, turn, homedir(), entry.account)
    }
    return kind === 'acp'
      ? runAcp(
          launch,
          turn,
          target.definition.source === 'qoder' ||
            target.definition.source === 'workbuddy' ||
            options.restrictedTrial?.(input.ctx) === true
        )
      : runClaude(launch, turn)
  }
  function details(agentRef: string) {
    const entry = ready.get(agentRef)
    if (entry) {
      return {
        ...entry.handshake,
        claudeRoute: entry.claudeRoute,
        claudeGatewayReady: entry.claudeRoute === 'gateway' ? !!entry.account : undefined,
        qualification: entry.qualification && { ...entry.qualification },
      }
    }
  }
  function projectMode(agentRef: string, enabled: boolean) {
    const entry = ready.get(agentRef)
    if (!entry?.verification.delegation || entry.qualification?.project === undefined) {
      throw Error('该程序未通过项目模式验证')
    }
    // 只作为下一次握手的候选值。旧的执行引用立即失效，重新核验身份后才发布能力。
    ready.set(agentRef, {
      ...entry,
      verification: { delegation: false },
      qualification: { ...entry.qualification, project: enabled },
    })
  }
  return {
    drivers,
    run,
    analyze,
    details,
    projectMode,
    forget: (agentRef: string) => ready.delete(agentRef),
  }
}
