import type { Provider, Desktop } from '../forum/catalog'
import { label as displayText } from '../language'
import { CheckCircle, Globe, Info, TerminalWindow } from '@phosphor-icons/react'
import type { ReactNode } from 'react'
import { ProviderIcon } from '../pwa/provider-icons'
import type { Feature, RunState } from './contracts'
import type {
  AgentCommand,
  AgentResponse,
  AgentState,
  ManagedAgent,
  ManagedGroup,
  ManagedRun,
} from './management'

export const tabs = {
  agents: 'Agent 管理',
  groups: '群工具',
  phone: '手机权限',
  approvals: '待我审批',
  runs: '执行记录',
}
export const claudeSetupHint =
  '优先使用 CoWork 启动环境中的网关，其次读取本机 Claude Code 用户级 settings.json 的 env。第三方网关无需官方 OAuth 登录。未配置网关时才使用官方服务，配置不完整时暂停调用。'
const retest = '切换模型服务或更换凭据后，请重新测试连接并重新授权。'
const incomplete =
  '网关配置不完整时不会改用官方服务。请在 CoWork 启动环境或 Claude Code 用户级 settings.json 的 env 中配置 ANTHROPIC_BASE_URL，并在同一处设置 ANTHROPIC_AUTH_TOKEN 或 ANTHROPIC_API_KEY。修正后请重新测试连接。'

// 仅依据主进程给出的路由类型展示固定文案，界面不读取地址、凭据或环境变量内容。
export function claudeRouteInfo(agent: ManagedAgent) {
  switch (agent.claudeRoute) {
    case 'gateway':
      return {
        label: '第三方网关',
        blocked: !agent.claudeGatewayReady,
        hint: agent.claudeGatewayReady
          ? '使用本机网关配置，无需官方 OAuth 登录。' + retest
          : '当前 Claude Code 构建尚未通过核验，不能使用网关凭据。请更换为支持的原生程序并重新测试连接。',
        trial: '本次内容将发送至本机配置的第三方网关。',
        auth: '请核对本机第三方网关的地址与凭据，重新测试连接。无需官方 OAuth 登录。',
      }
    case 'oauth':
      return {
        label: 'Claude 官方服务（OAuth）',
        blocked: false,
        hint: '未配置第三方网关，使用 Claude Code 的官方登录。' + retest,
        trial: '本次内容将发送至 Claude 官方服务，使用 Claude Code 的 OAuth 登录。',
        auth: '请在 Claude Code 中通过官方 OAuth 登录，再回到这里测试连接并重试。',
      }
    case 'invalid':
      return {
        label: '网关配置不可用',
        blocked: true,
        hint: incomplete,
        auth: incomplete,
      }
    default:
      return {
        label: '待检测',
        blocked: false,
        hint: claudeSetupHint,
        trial: '请先测试连接，确认当前模型服务。',
        auth: '请先测试连接，确认使用第三方网关还是 Claude 官方服务，再核对相应凭据。',
      }
  }
}

export type Tab = keyof typeof tabs
export type Device = AgentState['phone']['devices'][number]
export type Draft =
  | { type: 'add'; agent?: ManagedAgent; provider?: Provider }
  | { type: 'batch' }
  | { type: 'inbound' }
  | { type: 'proxy'; agent: ManagedAgent }
  | { type: 'tools'; group: ManagedGroup }
  | { type: 'device'; device: Device; agent: ManagedAgent }
  | { type: 'trial'; agent: ManagedAgent; run?: ManagedRun }
  | { type: 'confirm'; title: string; content: ReactNode; action: string; commands: AgentCommand[] }
export type Controls = {
  library?: ReturnType<typeof import('../forum/projects').useLibrary>
  state: AgentState
  busy: boolean
  open(draft: Draft): void
  send(command: AgentCommand): Promise<AgentResponse | undefined>
}

export const capabilities: Record<Feature, string> = {
  start: '新建会话',
  resume: '续聊历史',
  history: '查看历史',
  stream: '流式输出',
  cancel: '停止任务',
  approval: '工具审批',
  image: '图片提问',
  steer: '执行中补充指令',
  fork: '分支会话',
  shared: '复用桌面会话',
  isolatedAnalysis: '隔离分析',
  remoteText: '文本问答',
  taskQuery: '查询任务',
  supplement: '补充文字',
  outboundConfirm: '外发确认',
}
export const runLabels: Record<RunState, string> = {
  queued: '排队中',
  starting: '启动中',
  running: '执行中',
  approval: '待审批',
  stopping: '申请取消中',
  inputRequired: '待补充',
  authRequired: '待认证',
  rejected: '已拒绝',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  unknown: '状态未知',
}
const statuses: Record<string, string> = {
  ready: '可用',
  verified: '可用',
  disabled: '已停用',
  expired: '需复检',
  checking: '检测中',
  missing: '未安装',
  localOnly: '仅本机',
  pending: '待检测',
  notConfirmed: '未确认',
  changed: '需复检',
  authRequired: '需认证',
  invalidProgram: '程序无效',
  unsupportedVersion: '版本不兼容',
  handshakeFailed: '连接异常',
  noDriver: '驱动不可用',
  revoked: '已撤销',
}

export function needsProxyChoice(a: ManagedAgent) {
  return (
    !!a.proxyUnreadable ||
    (a.source !== 'desktop' && a.source !== 'remote' && a.networkRef === 'codex' && !a.proxy)
  )
}
export function statusOf(a: ManagedAgent, outbound = true) {
  return displayText(statusText(a, outbound))
}
function statusText(a: ManagedAgent, outbound = true) {
  if (!a.enabled) {
    return '已停用'
  }
  if (needsProxyChoice(a)) {
    return '待确认代理'
  }
  if (a.kind === 'a2a') {
    if (!outbound) {
      return '出站已关闭'
    }
    if (!a.remote) {
      return '需重新添加'
    }
    if (a.remote.status !== 'verified') {
      return a.remote.status === 'pending' ? '待验证' : (statuses[a.remote.status] ?? '需复检')
    }
  }
  return statuses[a.status] ?? '待检测'
}
export function canProbe(a: ManagedAgent, outbound: boolean) {
  return (
    a.enabled &&
    a.status !== 'checking' &&
    !needsProxyChoice(a) &&
    (a.kind !== 'a2a' || (outbound && a.remote?.status === 'verified'))
  )
}
export function canDelegate(a: ManagedAgent, outbound: boolean) {
  return (
    canProbe(a, outbound) &&
    a.canDelegate &&
    a.features.includes('start') &&
    (a.kind !== 'claude' || !claudeRouteInfo(a).blocked)
  )
}
export function describe(a: Pick<ManagedAgent, 'kind' | 'source' | 'claudeRoute'>) {
  if (a.source === 'qoder' || a.source === 'workbuddy') {
    return (a.source === 'qoder' ? 'Qoder CLI' : 'CodeBuddy CLI') + ' · ACP · --acp'
  }
  if (a.kind === 'a2a') {
    return displayText('远程服务 · A2A')
  }
  if (a.kind === 'claude' && a.claudeRoute) {
    return (
      displayText('独立 CLI') +
      ' · ' +
      displayText(
        a.claudeRoute === 'gateway'
          ? '第三方网关'
          : a.claudeRoute === 'oauth'
            ? '官方登录'
            : '网关配置不可用'
      )
    )
  }
  const source = a.source === 'desktop' ? '桌面版' : a.kind === 'acp' ? '本机程序' : '独立 CLI'
  return (
    displayText(source) +
    ' · ' +
    { codex: 'App Server', dsh: 'DSH SDK', claude: 'Stream JSON', acp: 'ACP' }[a.kind]
  )
}
export function Activity({ value }: { value: string }) {
  const matches = (labels: string[]) => labels.some((s) => s === value || displayText(s) === value)
  const tone = matches(['可用', '已连接', '已完成', '在线', '已接入', '可接单'])
    ? 'good'
    : matches(['已停用', '已拒绝', '已取消', '未安装'])
      ? 'muted'
      : matches(['失败', '程序无效', '连接异常', '状态未知', '检测失败'])
        ? 'error'
        : 'pending'
  return <span className={'am-activity ' + tone}>{value}</span>
}
export function DesktopMark({ id, large }: { id: Desktop; large?: boolean }) {
  return (
    <Mark
      agent={{ kind: 'acp', source: id === 'desk-qoder' ? 'qoder' : 'workbuddy' }}
      large={large}
    />
  )
}

export function ModelMark({ id, large }: { id: Provider; large?: boolean }) {
  return (
    <span className={'am-mark model-icon ' + id + (large ? ' large' : '')} aria-hidden="true">
      <svg width="72%" viewBox="0 0 32 32" fill="currentColor">
        {id === 'doubao' ? (
          <>
            <path
              d="M3 15C3 7 9 3 16 3s13 5 13 12c0 8-7 13-14 12L7 30l1-6a12 12 0 0 1-5-9"
              fill="#4388ef"
            />
            <rect x="7" y="10" width="18" height="12" rx="6" fill="#fff" />
            <path stroke="#2453a1" strokeWidth="2.5" strokeLinecap="round" d="M13 15v2m6-2v2" />
          </>
        ) : id === 'qwen' ? (
          <>
            {[0, 120, 240].map((angle) => (
              <path
                key={angle}
                transform={'rotate(' + angle + ' 16 16)'}
                d="M16 1l8 13-3 5-5-8-4 7H6z"
                fill="#6947e8"
              />
            ))}
          </>
        ) : id === 'kimi' ? (
          <>
            <path d="M5 5h5v22H5zm6 12L21 6h6L17 17l11 10h-7z" />
            <circle cx="27" cy="4" r="2.5" fill="#1689ee" />
          </>
        ) : (
          <path
            stroke="#e34161"
            fill="none"
            strokeWidth="3.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M3 22l5-13 6 13 4-9 5 9 5-13"
          />
        )}
      </svg>
    </span>
  )
}

export function Mark({
  agent,
  large = false,
}: {
  agent?: Pick<ManagedAgent, 'kind' | 'source'>
  large?: boolean
}) {
  if (agent?.source === 'qoder' || agent?.source === 'workbuddy') {
    return (
      <span className={'am-mark ' + agent.source + (large ? ' large' : '')} aria-hidden="true">
        {agent.source === 'qoder' ? 'Q' : 'W'}
      </span>
    )
  }
  const name = agent?.source === 'opencode' ? 'opencode' : (agent?.kind ?? 'unknown')
  return (
    <span className={'am-mark ' + name + (large ? ' large' : '')} aria-hidden="true">
      {name === 'codex' || name === 'dsh' ? (
        <ProviderIcon provider={name} size={large ? 36 : 27} />
      ) : name === 'claude' ? (
        <svg width="75%" viewBox="0 0 40 40">
          {Array.from({ length: 15 }, (_, i) => (
            <path
              key={i}
              fill="currentColor"
              d={`M18 21 L${18.9 + (i % 3) * 0.32} ${1.7 + ((i * 5) % 4) * 0.72} L22 ${2.3 + ((i * 5) % 4) * 0.72} L21.5 21Z`}
              transform={`rotate(${i * 24 + ((i % 3) - 1) * 3} 20 20)`}
            />
          ))}
        </svg>
      ) : name === 'opencode' ? (
        <svg width="64%" viewBox="0 0 32 32">
          <path fill="#acafb5" d="M5 3h22v26H5z" />
          <path fill="#25272c" fillRule="evenodd" d="M3 1h26v30H3zM8 6h16v20H8z" />
          <path fill="white" d="M8 6h16v13H8z" />
        </svg>
      ) : name === 'a2a' ? (
        <Globe weight="duotone" size={large ? 31 : 23} />
      ) : (
        <TerminalWindow size={large ? 31 : 23} />
      )}
    </span>
  )
}
export function Hint({ children, warn = false }: { children: ReactNode; warn?: boolean }) {
  return (
    <div className={'am-hint' + (warn ? ' warn' : '')}>
      <Info size={16} />
      <span>{children}</span>
    </div>
  )
}
export function Choice({
  icon,
  title,
  detail,
  selected,
  disabled = false,
  choose,
}: {
  icon: ReactNode
  title: string
  detail: string
  selected: boolean
  disabled?: boolean
  choose(): void
}) {
  return (
    <button
      className="am-choice"
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      onClick={choose}
    >
      {icon}
      <span className="am-stack">
        <strong>{title}</strong>
        <small>{detail}</small>
      </span>
      {selected && <CheckCircle weight="fill" size={18} />}
    </button>
  )
}
export function accessList(state: AgentState, agentRef: string) {
  const groups = state.groups
    .filter((g) => g.agentRef === agentRef && g.mode !== 'off')
    .map((g) => ({
      label: g.title,
      personal: g.personal,
      detail: g.mode === 'local' ? '本地模式' : '只读分析',
      id: g.id,
    }))
  const targets = state.phone.targets.filter((t) => t.agentRef === agentRef)
  const phone = state.phone.devices.flatMap((d) =>
    d.grants.flatMap((g) => {
      const target = targets.find((t) => t.targetId === g.targetId)
      if (!target) {
        return []
      }
      const detail =
        target.target === 'remoteText'
          ? '可发送文字'
          : (target.workspaceLabel ?? target.label) +
            ' · ' +
            (g.mode === 'view' ? '仅查看' : '可执行')
      return [{ id: d.id, label: d.account, detail }]
    })
  )
  return { groups, phone, total: groups.length + phone.length }
}
