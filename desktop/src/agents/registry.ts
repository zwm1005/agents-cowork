import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { z } from 'zod'
import type { Cipher } from '../tasks/store'
import { canStart, intersectFeatures, visibleAgent } from './capabilities'
import {
  feature,
  ref,
  trustedContext,
  type AgentInfo,
  type DriverKind,
  type Feature,
  type TrustedContext,
} from './contracts'
import {
  agentDefinition,
  createProgramDiscovery,
  DiscoveryError,
  withProbeDirectory,
  type AgentDefinition,
  type DesktopPrograms,
  type ProbeEnvironment,
  type Program,
} from './discovery'

const identity = z.strictObject({
  accountRef: ref,
  version: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[^\p{C}]+$/u),
  fingerprint: ref,
})
const evidence = z.strictObject({
  features: z.array(feature).max(feature.options.length),
  delegationVerified: z.boolean(),
  textOnly: z.literal(true).optional(),
  authenticated: z.boolean().optional(),
})
const record = z.strictObject({
  agentRef: z.uuid(),
  revision: z.number().int().positive(),
  definition: agentDefinition,
  enabled: z.boolean(),
  receipt: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
})
const schema = z.strictObject({
  version: z.literal(1),
  agents: z.array(record).max(128),
})
type Identity = z.infer<typeof identity>
type Registration = z.infer<typeof record>
type RegistryStorage = { read(): unknown; write(data: z.infer<typeof schema>): void }
type Status =
  | 'pending'
  | 'checking'
  | 'ready'
  | 'localOnly'
  | 'disabled'
  | 'handshakeFailed'
  | 'notConfirmed'
  | 'noDriver'
  | 'expired'
  | DiscoveryError['code']
type Entry = Registration & {
  status: Status
  checked?: Identity & { features: Feature[]; expires: number; authenticated?: boolean }
  controller?: AbortController
}
export type ProbeTarget = {
  agentRef: string
  definition: AgentDefinition
  program?: Program
}
export type RegistryDriver = {
  // 只读复检。fingerprint 还需涵盖账号、代理策略或远程端点与凭据修订。
  inspect(target: ProbeTarget): Promise<Identity>
  // 仅允许已确认的程序或宿主验证过的内置程序握手。能力及可委托性由驱动的实际验证结果给出。
  probe(target: ProbeTarget, env: ProbeEnvironment): Promise<z.infer<typeof evidence>>
}
export type RegistryOptions = {
  drivers: Partial<Record<DriverKind, RegistryDriver>>
  authorizeSettings(ctx: TrustedContext): boolean
  confirm(preview: ProbeTarget & Identity): Promise<boolean>
  trustBuiltin?: (kind: 'codex' | 'dsh', file: string) => Promise<boolean>
  programs?: DesktopPrograms
  storage?: RegistryStorage
  now?: () => number
  cacheMs?: number
  timeoutMs?: number
  onUnavailable?: (ref: string) => void
  onDesktopChanged?: (ref: string) => void
}
export type ResolvedAgent = AgentInfo &
  Identity & {
    features: Feature[]
    source: AgentDefinition['source']
    revision: number
  }

// 使用主进程的 codec 与原子写入器。只保存登记和验证摘要，运行中的能力缓存不跨进程。
export function encryptedRegistry(
  file: string,
  vault: () => Cipher,
  atomic: (path: string, text: string) => void
): RegistryStorage {
  return {
    read() {
      const info = lstatSync(file, { throwIfNoEntry: false })
      if (!info) {
        return { version: 1, agents: [] }
      }
      if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 * 1024) {
        throw Error('无法读取 Agent 登记')
      }
      return JSON.parse(vault().open(Buffer.from(readFileSync(file, 'utf8'), 'base64')))
    },
    write(data) {
      const text = vault().seal(JSON.stringify(data)).toString('base64')
      if (text.length > 4 * 1024 * 1024) {
        throw Error('Agent 登记过大')
      }
      atomic(file, text)
    },
  }
}

function hash(...values: unknown[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}

// 名称只用于展示，不属于本机程序或远程服务的身份。
function sourceKey(definition: AgentDefinition) {
  const { label, ...source } = definition
  // 旧 direct 登记没有 proxy 字段，与显式关闭等价。
  if ('proxy' in source && source.proxy?.mode === 'off' && !source.proxy.address) {
    delete source.proxy
  }
  return hash(source)
}

function supported(def: AgentDefinition, measured: Feature[]) {
  const common: Feature[] = ['start', 'stream', 'cancel', 'approval', 'history']
  const allowed: Record<DriverKind, Feature[]> = {
    codex: [...common, 'resume', 'image', 'isolatedAnalysis', 'steer', 'fork'],
    dsh: common,
    acp: [...common, 'resume'],
    claude: [...common, 'resume'],
    a2a: ['start', 'remoteText', 'outboundConfirm', 'taskQuery', 'supplement', 'cancel'],
  }
  if (def.source === 'desktop' && process.platform === 'darwin') {
    allowed.codex.push('shared')
  }
  return intersectFeatures(allowed[def.kind], measured)
}

/** settings 留在受信桌面主进程。业务层仅获得 list、resolve，不得透传登记或探测方法。 */
export function createAgentRegistry(options: RegistryOptions) {
  const now = options.now ?? Date.now
  const discover = createProgramDiscovery(options.programs)
  const entries = new Map<string, Entry>()
  if (options.storage) {
    const data = schema.safeParse(options.storage.read())
    if (!data.success) {
      throw Error('无法解析 Agent 登记')
    }
    for (const item of data.data.agents) {
      if (entries.has(item.agentRef)) {
        throw Error('实例编号重复')
      }
      entries.set(item.agentRef, { ...item, status: item.enabled ? 'pending' : 'disabled' })
    }
  }

  function admin(ctx: TrustedContext) {
    if (
      !trustedContext.safeParse(ctx).success ||
      ctx.entry !== 'local' ||
      options.authorizeSettings(ctx) !== true
    ) {
      throw Error('仅可通过本机设置管理 Agent')
    }
  }
  function get(agentRef: string) {
    const entry = entries.get(agentRef)
    if (!entry) {
      throw Error('未登记的 Agent')
    }
    return entry
  }
  function status(entry: Entry) {
    if (entry.checked && now() >= entry.checked.expires) {
      return 'expired'
    }
    return entry.status
  }
  function describe(entry: Entry) {
    const { agentRef, revision, enabled, definition, checked } = entry
    const state = status(entry)
    const incompatible = state === 'unsupportedVersion' || state === 'handshakeFailed'
    const located = !!checked || incompatible || state === 'notConfirmed'
    return {
      agentRef,
      revision,
      enabled,
      reconnecting: definition.source === 'desktop' && !!entry.receipt && state === 'checking',
      recoverable:
        !!entry.receipt &&
        definition.source === 'desktop' &&
        enabled &&
        ['pending', 'missing', 'handshakeFailed', 'authRequired'].includes(state),
      definition: structuredClone(definition),
      status: state,
      installed:
        definition.kind === 'a2a' ? undefined : state === 'missing' ? false : located || undefined,
      compatible: incompatible ? false : (!!checked && state !== 'expired') || undefined,
      authenticated:
        state === 'authRequired' ? false : state === 'expired' ? undefined : checked?.authenticated,
      canDelegate: state === 'ready',
      version: checked?.version,
      accountRef: checked?.accountRef,
      features: state === 'expired' ? [] : [...(checked?.features ?? [])],
    }
  }
  function save(entry: Entry, remove = false) {
    const previous = entries.get(entry.agentRef)
    // 禁用、移除或身份变更时，先阻断旧引用。持久化失败也不能退回旧的可执行缓存。
    if (previous) {
      entries.set(previous.agentRef, change(previous, 'disabled'))
      previous.controller?.abort()
    }
    if (options.storage) {
      const next = [...entries.values()]
        .filter((item) => !remove || item.agentRef !== entry.agentRef)
        .map((item) => (item.agentRef === entry.agentRef ? entry : item))
      if (!remove && !previous) {
        next.push(entry)
      }
      const agents = next.map(({ agentRef, revision, enabled, definition, receipt }) => ({
        agentRef,
        revision,
        enabled,
        definition,
        receipt,
      }))
      options.storage.write(schema.parse({ version: 1, agents }))
    }
    if (remove) {
      entries.delete(entry.agentRef)
    } else {
      entries.set(entry.agentRef, entry)
    }
  }
  function change(entry: Entry, status: Status): Entry {
    return {
      agentRef: entry.agentRef,
      definition: entry.definition,
      enabled: status !== 'disabled' && status !== 'unsupportedVersion',
      revision: entry.revision + 1,
      status,
    }
  }
  function validate(input: unknown, except?: string) {
    const parsed = agentDefinition.safeParse(input)
    if (!parsed.success) {
      throw Error('请核对 Agent 类型、程序位置和参数')
    }
    // 多个独立实例可选用同一个程序，也可同时直连。内置服务和远程绑定仍各自唯一。
    const singleton = parsed.data.source === 'desktop' || parsed.data.source === 'remote'
    const key = sourceKey(parsed.data)
    for (const { agentRef, definition } of entries.values()) {
      if (
        except !== agentRef &&
        (definition.label === parsed.data.label || (singleton && key === sourceKey(definition)))
      ) {
        throw Error('Agent 名称或配置重复')
      }
    }
    return parsed.data
  }
  async function inspect(entry: Entry, driver: RegistryDriver) {
    const definition = structuredClone(entry.definition)
    const target: ProbeTarget = { agentRef: entry.agentRef, definition }
    if (definition.source !== 'remote') {
      target.program = await discover(definition)
    }
    const info = identity.parse(await driver.inspect(structuredClone(target)))
    const fingerprint = hash(entry.agentRef, sourceKey(definition), target.program, info)
    return { target, info: { ...info, fingerprint } }
  }
  function failed(entry: Entry, status: Status): Entry {
    if (
      entry.definition.source === 'desktop' &&
      entry.receipt &&
      ['missing', 'handshakeFailed', 'authRequired'].includes(status)
    ) {
      // 暂时离线只清除运行能力。下次握手仍须逐项匹配上次成功的回执。
      return { ...entry, status, checked: undefined }
    }
    return change(entry, status)
  }
  async function probe(
    ctx: TrustedContext,
    agentRef: string,
    background?: AbortSignal,
    discovery = false
  ) {
    admin(ctx)
    const entry = get(agentRef)
    if (!entry.enabled || entry.controller) {
      throw Error('实例已停用或正在检测')
    }
    const { definition } = entry
    if (
      discovery &&
      (!background || entry.receipt || entry.status !== 'pending' || !options.trustBuiltin)
    ) {
      throw Error('无法检测该程序')
    }
    if (
      background &&
      (definition.source !== 'desktop' || (!entry.receipt && !discovery) || entry.checked)
    ) {
      throw Error('该实例不支持自动连接')
    }
    const driver = options.drivers[definition.kind]
    if (!driver) {
      save(change(entry, 'noDriver'))
      return describe(get(agentRef))
    }
    const controller = new AbortController()
    const pending: Entry = { ...entry, status: 'checking', checked: undefined, controller }
    entries.set(agentRef, pending)
    const current = () => {
      background?.throwIfAborted()
      admin(ctx)
      if (entries.get(agentRef) !== pending) {
        throw new DiscoveryError('changed')
      }
    }
    let next: Entry
    try {
      const { target, info } = await inspect(entry, driver)
      current()
      // 旧版只存回执，不存可直接运行的授权。只尝试还原两种内置程序的固定能力集。
      // 在执行任何程序之前，验证路径、二进制、账号、配置、代理和能力全部匹配。
      if (discovery) {
        if (
          definition.source !== 'desktop' ||
          !target.program ||
          !(await options.trustBuiltin?.(definition.kind, target.program.executable))
        ) {
          throw new DiscoveryError('invalidProgram')
        }
        current()
      } else if (background) {
        const expected: Feature[] = ['start', 'cancel', 'approval']
        if (definition.kind === 'codex') {
          expected.push('resume', 'image', 'isolatedAnalysis')
        }
        if (
          entry.receipt !== hash(info.fingerprint, supported(definition, expected), true, undefined)
        ) {
          throw new DiscoveryError('changed')
        }
      }
      const approved =
        !!background || (await options.confirm(structuredClone({ ...target, ...info })))
      current()
      if (approved !== true) {
        next =
          definition.source === 'desktop'
            ? change(entry, 'notConfirmed')
            : { ...entry, status: 'notConfirmed', checked: undefined }
      } else {
        // 用户确认窗口可能开很久，握手前后都核对同一份程序、账号和绑定。
        const recheck = async () => {
          const latest = await inspect(entry, driver)
          current()
          if (latest.info.fingerprint !== info.fingerprint) {
            throw new DiscoveryError('changed')
          }
        }
        await recheck()
        const signal = AbortSignal.any([
          controller.signal,
          ...(background ? [background] : []),
          AbortSignal.timeout(options.timeoutMs ?? 15000),
        ])
        const report = evidence.parse(
          await withProbeDirectory(signal, (env) => {
            current()
            return driver.probe(target, env)
          })
        )
        signal.throwIfAborted()
        await recheck()
        signal.throwIfAborted()
        const features = supported(definition, report.features)
        const start = canStart({
          agentRef,
          kind: definition.kind,
          label: definition.label,
          features,
        })
        if (!start && !features.includes('isolatedAnalysis')) {
          throw Error('未通过协议握手')
        }
        const needsApproval = definition.kind === 'claude' || definition.kind === 'acp'
        const restrictedText =
          report.textOnly === true &&
          ((definition.kind === 'claude' && definition.source === 'cli') ||
            definition.source === 'opencode') &&
          features.includes('cancel') &&
          report.features.every((key) => ['start', 'cancel', 'stream'].includes(key))
        const delegated =
          report.delegationVerified &&
          (definition.kind === 'a2a'
            ? report.authenticated === true
            : report.authenticated !== false) &&
          (report.textOnly
            ? restrictedText
            : !needsApproval || (features.includes('approval') && features.includes('cancel')))
        const receipt = hash(info.fingerprint, features, delegated, report.authenticated)
        if (background && !discovery && receipt !== entry.receipt) {
          throw new DiscoveryError('changed')
        }
        next = {
          ...entry,
          receipt,
          status: delegated ? 'ready' : 'localOnly',
          revision: entry.revision + Number(!!entry.receipt && entry.receipt !== receipt),
          checked: {
            ...info,
            features,
            authenticated: report.authenticated,
            // 每次 resolve 都会复检身份。长任务不应因默认的短时缓存失去回传权限。
            expires: now() + (options.cacheMs ?? Infinity),
          },
        }
      }
    } catch (error) {
      background?.throwIfAborted()
      const failure = error instanceof DiscoveryError ? error.code : 'handshakeFailed'
      next =
        discovery && ['missing', 'handshakeFailed', 'authRequired'].includes(failure)
          ? { ...entry, status: failure }
          : failed(entry, failure)
    }
    if (entries.get(agentRef) !== pending) {
      throw Error('实例已变更，请刷新')
    }
    if (background && next.receipt === entry.receipt && next.revision === entry.revision) {
      entries.set(agentRef, next)
    } else {
      save(next)
    }
    if (describe(next).recoverable) {
      options.onUnavailable?.(agentRef)
    }
    return describe(next)
  }
  async function resolve(
    ctx: TrustedContext,
    agentRef: string
  ): Promise<ResolvedAgent | undefined> {
    const parsed = trustedContext.safeParse(ctx)
    const entry = entries.get(agentRef)
    if (!parsed.success || !entry?.checked || status(entry) === 'expired') {
      return
    }
    const {
      checked,
      revision,
      definition: { kind, source, label },
    } = entry
    const caller = parsed.data
    if (caller.entry !== 'local' && entry.status !== 'ready') {
      return
    }
    const analysis = caller.entry === 'board' || caller.entry === 'a2aInbound'
    let features = [
      ...visibleAgent(
        caller,
        { agentRef, kind, label, features: checked.features },
        checked.features
      ).features,
    ]
    if (analysis) {
      features = []
    }
    if ((analysis || caller.entry === 'group') && checked.features.includes('isolatedAnalysis')) {
      features.push('isolatedAnalysis')
    }
    const driver = options.drivers[kind]
    if (!driver || !features.length) {
      return
    }
    try {
      const { info } = await inspect(entry, driver)
      if (info.fingerprint !== checked.fingerprint) {
        throw new DiscoveryError('changed')
      }
      if (entries.get(agentRef) === entry && status(entry) !== 'expired') {
        return { agentRef, kind, source, label, features, revision, ...info }
      }
    } catch (error) {
      if (entries.get(agentRef) === entry) {
        const next = failed(
          entry,
          error instanceof DiscoveryError
            ? error.code
            : entry.definition.source === 'desktop'
              ? 'handshakeFailed'
              : 'changed'
        )
        save(next)
        if (describe(next).recoverable) {
          options.onUnavailable?.(agentRef)
        } else if (entry.definition.source === 'desktop') {
          options.onDesktopChanged?.(agentRef)
        }
      }
    }
  }
  async function list(ctx: TrustedContext, grantedRefs: readonly string[]): Promise<AgentInfo[]> {
    const result: AgentInfo[] = []
    for (const agentRef of new Set(grantedRefs)) {
      const info = await resolve(ctx, agentRef)
      if (info) {
        result.push({ agentRef, kind: info.kind, label: info.label, features: info.features })
      }
    }
    return result
  }
  const settings = {
    register(ctx: TrustedContext, input: unknown) {
      admin(ctx)
      if (entries.size >= 128) {
        throw Error('Agent 数量已达上限')
      }
      const entry: Entry = {
        agentRef: randomUUID(),
        revision: 1,
        definition: validate(input),
        enabled: true,
        status: 'pending',
      }
      save(entry)
      return describe(entry)
    },
    update(ctx: TrustedContext, agentRef: string, input: unknown) {
      admin(ctx)
      const current = get(agentRef)
      const definition = validate(input, agentRef)
      const sameSource = sourceKey(current.definition) === sourceKey(definition)
      const entry =
        sameSource && !current.controller
          ? { ...current, definition }
          : { ...change(current, current.enabled ? 'pending' : 'disabled'), definition }
      save(entry)
      return describe(entry)
    },
    invalidate(ctx: TrustedContext, agentRef: string) {
      admin(ctx)
      const entry = get(agentRef)
      save(change(entry, entry.enabled ? 'pending' : 'disabled'))
    },
    setEnabled(ctx: TrustedContext, agentRef: string, enabled: boolean) {
      admin(ctx)
      const entry = get(agentRef)
      if (z.boolean().parse(enabled) !== entry.enabled) {
        save(change(entry, enabled ? 'pending' : 'disabled'))
      }
      return describe(get(agentRef))
    },
    remove(ctx: TrustedContext, agentRef: string) {
      admin(ctx)
      save(get(agentRef), true)
    },
    list(ctx: TrustedContext) {
      admin(ctx)
      return [...entries.values()].map(describe)
    },
    probe,
  }
  return { settings, resolve, list }
}
