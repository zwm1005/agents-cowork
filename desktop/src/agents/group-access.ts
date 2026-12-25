import type { SessionBindings } from './bindings'
import type { RemoteScope } from './a2a/client'
import type {
  AgentInfo,
  AnalysisRequest,
  Feature,
  RemoteRequest,
  RunRequest,
  TrustedContext,
} from './contracts'
import { digest, ownerKey } from './journal'
import type { AgentIdentity, GroupPolicyStore, GroupTarget } from './policy'
import type { createAgentRegistry } from './registry'
import type { Access } from './service'

type Awaitable<T> = T | Promise<T>
type Task = AnalysisRequest | RunRequest
type Endpoint = Pick<AgentIdentity, 'agentRef' | 'revision' | 'fingerprint'> & { endpoint: string }
export type GroupAccessOptions = {
  store: GroupPolicyStore
  registry: Pick<ReturnType<typeof createAgentRegistry>, 'resolve'>
  sessions?: Pick<SessionBindings, 'lookup'>
  dshFingerprint?: (root: string) => Awaitable<string | undefined>
  // 仅读取主进程受信的目标绑定，不接收私信带来的地址，也不在这里取密钥。
  destination?: (agent: AgentIdentity) => Awaitable<Endpoint | undefined>
  validateImage?: (ctx: TrustedContext, requestId: string, imageRef: string) => Awaitable<boolean>
  validateContinuation?: (
    ctx: TrustedContext,
    req: RemoteRequest,
    target: Extract<GroupTarget, { mode: 'remoteText' }>,
    scope: RemoteScope,
    requestKey: string
  ) => Awaitable<boolean>
}

function remoteOrigin(agent: AgentIdentity, target?: Endpoint) {
  if (
    !target ||
    target.agentRef !== agent.agentRef ||
    target.revision !== agent.revision ||
    target.fingerprint !== agent.fingerprint
  ) {
    return
  }
  const url = new URL(target.endpoint)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    return
  }
  // 路径可能包含租户信息。审批只显示服务名和来源，实际路径参与授权摘要。
  return url.origin
}

// 仅供已切换的群使用。未迁移、暂停、失效均拒绝，不兜底到旧群授权或默认 Codex。
export function createGroupAccess(options: GroupAccessOptions) {
  const { store, registry } = options
  async function authorize(ctx: TrustedContext): Promise<Access[]> {
    if (ctx.entry !== 'group') {
      return []
    }
    try {
      const selected = store.grant(ctx)
      const project =
        selected.mode === 'local' && selected.agent.kind === 'dsh'
          ? await options.dshFingerprint?.(selected.root)
          : undefined
      const endpoint =
        selected.mode === 'remoteText' ? await options.destination?.(selected.agent) : undefined
      const current = await registry.resolve(ctx, selected.agent.agentRef)
      if (!current) {
        return []
      }
      // 等待程序探测期间可能发生改派、撤权和目录变化。只用最后复核通过的身份。
      const target = store.resolve(ctx, { ...current, dshFingerprint: project })
      const { agentRef, kind, label, features } = current
      const agent: AgentInfo = { agentRef, kind, label, features }
      const identity = digest([ownerKey(ctx), target, endpoint?.endpoint])
      if (target.mode === 'remoteText') {
        const origin = remoteOrigin(target.agent, endpoint)
        if (!origin) {
          return []
        }
        const allowed: Feature[] = ['start', 'remoteText', 'outboundConfirm', 'cancel', 'taskQuery']
        if (options.validateContinuation) {
          allowed.push('supplement')
        }
        return [
          { mode: 'remoteText', agent, identity, allowed, destination: label + ' · ' + origin },
        ]
      }
      const access: Access[] = []
      const desktopCodex = kind === 'codex' && current.source === 'desktop'
      if (desktopCodex && features.includes('isolatedAnalysis')) {
        access.push({
          mode: 'analysis',
          agent,
          identity,
          allowed: ['isolatedAnalysis'],
          purposes: target.mode === 'groupRead' ? ['intent', 'groupRead'] : ['intent'],
        })
      }
      if (target.mode === 'local') {
        const allowed: Feature[] = ['start', 'approval', 'cancel', 'stream']
        if (kind !== 'dsh' && options.sessions) {
          allowed.push('resume')
        }
        if (kind === 'codex' && options.validateImage) {
          allowed.push('image')
        }
        access.push({
          mode: 'local',
          agent,
          identity,
          allowed,
          root: target.root,
          workspaceRef: target.workspaceRef,
          ...(target.dshFingerprint ? { dshFingerprint: target.dshFingerprint } : {}),
        })
      }
      return access
    } catch {
      // 入口只获得可用集合，不把注册表、目录或密钥库错误交给来信方。
      return []
    }
  }

  async function validateRefs(ctx: TrustedContext, req: Task, access: Access) {
    if (ctx.entry !== 'group') {
      return false
    }
    try {
      const target = store.grant(ctx)
      if ('target' in req && req.target === 'remoteText') {
        if (
          !req.continuationRef ||
          target.mode !== 'remoteText' ||
          access.mode !== 'remoteText' ||
          req.agentRef !== target.agent.agentRef ||
          (await options.validateContinuation?.(
            ctx,
            req,
            target,
            { ownerKey: ownerKey(ctx), identity: access.identity, agentRef: target.agent.agentRef },
            digest([ownerKey(ctx), req.requestId])
          )) !== true
        ) {
          return false
        }
      } else {
        if (target.mode === 'remoteText') {
          return false
        }
        if ('target' in req && req.sessionRef) {
          if (
            target.mode !== 'local' ||
            access.mode !== 'local' ||
            req.agentRef !== target.agent.agentRef ||
            req.workspaceRef !== target.workspaceRef ||
            !options.sessions?.lookup(ctx, target, req.sessionRef)?.native
          ) {
            return false
          }
        }
        if (
          'imageRef' in req &&
          req.imageRef &&
          (target.agent.kind !== 'codex' ||
            !access.agent.features.includes('image') ||
            (await options.validateImage?.(ctx, req.requestId, req.imageRef)) !== true)
        ) {
          return false
        }
      }
      // 等待引用检查时，账号、服务端点、审批对象或授权有变化均需重新发起。
      return (await authorize(ctx)).some((current) => digest(current) === digest(access))
    } catch {
      return false
    }
  }
  return { authorize, validateRefs }
}
