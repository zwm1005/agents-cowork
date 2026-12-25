import { forumPacket, type ForumCommand, type ForumPacket, type ForumResult } from './forum/wire'
import { services } from './services'
import { pulse, type Pulse, type Received } from './tasks/activity'
import type { UpdateState } from './updates/client'
import type { Observation, Outcome } from './tasks/model'
import type { ProxyAgent, ProxyInfo } from './proxy-address'
import { z } from 'zod'
import type { DispatchEvent, Reply, Registration } from './dispatch'
export const projectID = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/)
export const taskID = z.string().regex(/^[0-9a-f]{32}$/)
export const issue = z.enum(['余额不足', '支付超时', '渠道拒绝', '签名错误'])
export const answer = z.strictObject({
  id: taskID,
  proof: z.string().regex(/^[0-9A-F]{12}$/),
  result: issue,
  line: z.literal(2),
})
export const nickname = z
  .string()
  .trim()
  .regex(/^[\p{L}\p{N}_-]{1,16}$/u)
export const groupTitle = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[^\p{C}]+$/u)
export const peerID = z.string().regex(/^[0-9A-F]{8}$/)
export const mcpState = z.enum(['connected', 'enabled', 'off', 'unknown'])
export type McpState = z.infer<typeof mcpState>
export const member = z.strictObject({
  device: peerID,
  name: nickname,
  online: z.boolean(),
  owner: z.boolean(),
})
export type Member = z.infer<typeof member>
export const presence = member.extend({ me: z.boolean(), reachable: z.boolean(), mcp: mcpState })
export type Presence = z.infer<typeof presence>
const publicKey = z.string().regex(/^[A-Za-z0-9+/]{87}=$/)
const privateKey = z
  .string()
  .max(320)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/)
const certificate = z.strictObject({ device: peerID, name: nickname, key: publicKey })
export const ceiling = z.enum(['off', 'read', 'tools', 'full'])
export type Ceiling = z.infer<typeof ceiling>
export const groupMode = z.enum(['read', 'off', 'local'])
export type GroupMode = z.infer<typeof groupMode>
export const groupModeNames: Record<GroupMode, string> = {
  read: '只读分析',
  off: '暂停执行',
  local: '本地模式',
}
export type GroupKind = 'team' | 'personal'
export function groupPermits(
  limit: Ceiling = 'full',
  mode: 'off' | 'groupRead' | 'local' | 'remoteText',
  tools = false
) {
  return (
    mode === 'off' ||
    limit === 'full' ||
    (mode === 'groupRead' && (limit === 'tools' || (limit === 'read' && !tools)))
  )
}
export const directory = z.strictObject({
  policy: z
    .union([
      z.strictObject({
        limit: ceiling,
        revision: z.number().int().positive(),
        kind: z.never().optional(),
      }),
      z.strictObject({
        kind: z.literal('team'),
        mode: z.enum(['read', 'off']),
        revision: z.number().int().positive(),
      }),
      z.strictObject({
        kind: z.literal('personal'),
        mode: groupMode,
        revision: z.number().int().positive(),
      }),
    ])
    .optional(),
  entries: z.array(certificate).min(1).max(8),
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
})
export const admission = z.strictObject({
  id: taskID,
  project: projectID,
  seed: z.string().regex(/^[0-9a-f]{64}$/),
  signer: publicKey,
  directory,
})
export const savedRoom = admission.extend({
  // 展示资料与群主签名的初始身份分开保存，不影响握手和设备授权。
  title: groupTitle.optional(),
  aliases: z.record(peerID, nickname).optional(),
  self: peerID,
  privateKey,
  ownerKey: privateKey.optional(),
})
export type SavedRoom = z.infer<typeof savedRoom>
export type Directory = z.infer<typeof directory>
export type Admission = z.infer<typeof admission>
export function groupAccess(d: Directory) {
  const p = d.policy
  return p?.kind ? p : undefined
}
export function legacyLimit(d: Directory) {
  const p = d.policy
  return p?.kind ? 'off' : p?.limit
}
export function roomTitle(room: SavedRoom) {
  return room.title ?? (room.project.length <= 28 ? room.project + ' 协作群' : room.project)
}
export function namesFor(room: SavedRoom) {
  const names = new Map(room.directory.entries.map((e) => [e.device, e.name]))
  const taken = new Set([...names.values()].map((name) => name.toLowerCase()))
  // 保留入群名。离线时遇到相同的改名请求，按签名名单顺序消歧。
  for (const entry of room.directory.entries) {
    const next = room.aliases?.[entry.device]
    if (
      next &&
      (!taken.has(next.toLowerCase()) || next.toLowerCase() === entry.name.toLowerCase())
    ) {
      taken.add(next.toLowerCase())
      names.set(entry.device, next)
    }
  }
  return names
}
export type RoomCard = {
  mode?: GroupMode
  personal?: boolean
  revision?: number
  mcp?: import('./agents/mcp-grant').McpGrant
  harness?: boolean
  limit?: Ceiling
  title: string
  root: string
  id: string
  project: string
  name: string
  owner: boolean
  count: number
  auto: boolean
  selected?: boolean
  autoRead: boolean
  allowed: string[]
  agentGrants?: Record<string, number>
  agentWaiting?: Record<string, number>
  workdir?: string
  local?: LocalGrant
}
export const localGrant = z.strictObject({
  path: z.string().min(1),
  dsh: z.array(peerID).min(1).max(7).optional(),
  devices: z.array(peerID).min(1).max(7),
})
export type LocalGrant = z.infer<typeof localGrant>
export const grantInput = z.strictObject({
  id: taskID,
  devices: z.array(peerID).max(7),
  autoRead: z.boolean().optional(),
  local: localGrant.optional(),
  workdir: z.string().min(1).optional(),
})
const roomEvent = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('forum'), data: forumPacket }),
  z.strictObject({ kind: z.literal('profile'), name: nickname, title: groupTitle.optional() }),
  z.strictObject({ kind: z.literal('enrol'), key: publicKey }),
  z.strictObject({ kind: z.literal('welcome'), room: admission, title: groupTitle.optional() }),
  z.strictObject({ kind: z.literal('pulse'), mcp: mcpState }),
])
export type RoomEvent = z.infer<typeof roomEvent>
const payload = { id: taskID, project: projectID }
export const messageSize = 2400
const text = z.string().trim().min(1).max(messageSize)
// 与后台服务单次输出的读取预算一致，并预留状态前缀。限制对端分片占用的内存。
export const replyBudget = 2_000_032
export const replyText = z.string().min(1).max(replyBudget)
// 消息中的 URL 来自其他设备。只允许完整的网页地址，拒绝本机路径、凭据和应用协议。
export function messageUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 8192 || !/^https?:\/\//i.test(value)) {
    return
  }
  try {
    const url = new URL(value)
    if (!url.username && !url.password) {
      return url
    }
  } catch {
    return
  }
}
export const questionText = z.string().trim().min(1).max(65536)
export const screenshot = z
  .string()
  .max(1_500_000)
  .regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/)
const sample = z.enum(['A', 'B']).optional()
export const frame = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('group'), project: projectID, event: roomEvent }),
  z.strictObject({
    type: z.literal('intro'),
    device: z.string().regex(/^[0-9A-F]{8}$/),
    project: projectID,
  }),
  z.strictObject({ ...payload, type: z.literal('chat'), text }),
  z.strictObject({
    ...payload,
    type: z.literal('task'),
    text: questionText,
    replyTo: taskID.optional(),
    publicTask: z.literal(true).optional(),
    sample,
    image: screenshot.optional(),
  }),
  z.strictObject({ ...payload, type: z.literal('accepted') }),
  z.strictObject({ ...payload, type: z.literal('activity'), progress: pulse }),
  z.strictObject({ ...payload, type: z.literal('result'), text: replyText }),
  z.strictObject({ ...payload, type: z.literal('ack'), for: z.enum(['chat', 'task', 'result']) }),
  z.strictObject({ type: z.literal('bye') }),
])
export type Frame = z.infer<typeof frame>
export const intent = z.enum(['chat', 'question', 'task', 'unclear'])
export type Intent = z.infer<typeof intent>
// 兼容 0.8 的点对点信封。语义只在收件端判断，本机分类和接单凭据不随帧传输。
export type Item = Extract<Frame, { type: 'chat' | 'task' }> & {
  mine: boolean
  channel?: string
  peer?: string
  peerName?: string
  fromMobile?: boolean
  viaCodex?: boolean
  /** 仅在本机保存发送时的公开选择，不随点对点消息发送。 */
  workShare?: 'auto' | 'manual'
  queued?: boolean
  cancelled?: boolean
  restored?: boolean
  notification?: 'queued' | 'unavailable'
  hint?: Intent
  intent?: Intent
  accepted?: boolean
  progress?: Received
  result?: string
  resultAt?: number
  ack?: boolean
  reported?: boolean
  automation?: 'checking' | 'running' | 'manual' | 'ready' | 'sent'
  agentRevision?: number
  autoNote?: string
  // 本机侧写使用，History.write 会剥离它，不进入旧记录或 WebRTC 帧。
  localOutcome?: Observation
  threadId?: string
  at: number
}
export type Profile = { device: string }
export const defaults = {
  broker: services.broker,
  stun: services.stun,
  turn: services.turn,
  username: '',
  password: '',
  relayOnly: false,
}
// 省略 official 的旧配置始终按自托管读取，不能仅凭地址相同切换到官方服务。
export type Network = typeof defaults & { official?: boolean }
export function officialNetwork(relayOnly = false): Network {
  return { ...defaults, official: true, relayOnly }
}
export type Session = {
  phase: 'offline' | 'connecting' | 'waiting' | 'review' | 'linking' | 'ready'
  needsLogin?: boolean
  webrtc?: boolean
  info: string
  until?: number
  code?: string
  device?: string
  route?: string
  verify?: string
  nick?: string
}
export const cleanID = () => crypto.randomUUID().replaceAll('-', '')
export function makeCode() {
  let n
  do {
    n = crypto.getRandomValues(new Uint32Array(1))[0]
  } while (n >= 4200000000)
  return (n % 100000000).toString().padStart(8, '0')
}
export function normalize(s: string) {
  const code = s.replace(/[\s-]/g, '')
  if (!/^\d{8}$/.test(code)) {
    throw Error('验证码需要 8 位数字')
  }
  return code
}
export const configSchema = z
  .strictObject({
    official: z.boolean().optional(),
    broker: z
      .string()
      .max(240)
      .regex(/^wss:\/\/[a-zA-Z0-9.-]+(:[0-9]+)?(\/[a-zA-Z0-9_/.-]*)?$/),
    stun: z.string().regex(/^stun:[a-zA-Z0-9.-]+(:\d+)?$/),
    turn: z.string().regex(/^turns?:[a-zA-Z0-9.-]+(:\d+)?(\?transport=(tcp|udp))?$/),
    username: z.string().max(160),
    password: z.string().max(512),
    relayOnly: z.boolean(),
  })
  .refine((v) =>
    v.official
      ? !v.username &&
        !v.password &&
        v.broker === defaults.broker &&
        v.stun === defaults.stun &&
        v.turn === defaults.turn
      : !!v.username === !!v.password && (!v.relayOnly || !!v.password)
  )
export const autoInput = z.strictObject({
  agentRevision: z.number().int().positive().optional(),
  room: taskID,
  project: projectID,
  device: peerID,
  id: taskID,
  replyTo: taskID.optional(),
  text: questionText,
  image: screenshot.optional(),
})
export type AutoInput = z.infer<typeof autoInput>
export const grantErrors = {
  limit: '当前群类型或执行模式不允许此操作。',
  dsh_missing: '请确认已安装官方 DeepSeek Harness、配置了 API 密钥，并在应用中打开所选工作目录。',
  room: '已离开或切换协作群，请回到原群后重试。',
  mcp: '本机 MCP 未启用，请在「设置」中检查「开启协作」。',
  mcp_conflict:
    'Codex 配置冲突，授权未保存。请在「设置」中查看配置文件路径，核对 cowork 和旧版 tandem_dispatch。',
  mac_missing: '未找到 Codex 的后台程序。请选择本机已安装的 Codex.app，然后重新保存授权。',
  mac_unverified: '无法验证 Codex 应用或读取其程序。请选择已安装的官方 Codex 应用。',
  windows_missing:
    '未找到 Windows 版 Codex。请安装并打开 Codex，或检查 CODEX_CLI_PATH 指向的 codex.exe。',
  project: '工作目录不存在、已变化或无法读取，请重新选择。',
  members: '群成员已变化，请重新连接。',
  storage: '无法读取或加密本机群记录。请检查系统密钥存储，并允许 Agents CoWork 访问。',
  disk: '本机磁盘空间不足，授权未保存。请清理空间后重试。',
  write: '无法写入本机群记录，请检查应用数据目录的写入权限。',
  ipc: '未能确认本机设置是否保存，请重新打开执行环境检查。',
}
export type GrantFailure = keyof typeof grantErrors
export type GrantResult = { ok: true; cards: RoomCard[] } | { ok: false; reason: GrantFailure }
export type AutoResult =
  | { kind: 'manual'; note: string }
  | { kind: 'chat' | 'question' | 'unclear' }
  | { kind: 'result'; text: string; note?: string; threadId?: string; outcome?: Outcome | 'chat' }
export type ResumeTarget = { threadId: string; turnId: string }
export type Arrival = { room: string; key: string; title: string; from: string }
export type RuntimeStatus = {
  background: boolean
  login: boolean
  notifications: boolean
  alerts: boolean
  mcp: McpState
  heartbeat?: number
}
const dshID = z.string().regex(/^[0-9a-f]{64}$/)
export const dshBrowse = z.discriminatedUnion('action', [
  z.strictObject({ room: taskID, action: z.literal('projects') }),
  z.strictObject({ room: taskID, action: z.literal('select'), project: dshID }),
  z.strictObject({ room: taskID, action: z.literal('threads'), project: dshID }),
  z.strictObject({
    room: taskID,
    action: z.literal('history'),
    project: dshID,
    thread: dshID,
    cursor: dshID.optional(),
  }),
])
export type DshView =
  | {
      kind: 'projects'
      projects: { id: string; name: string; path: string }[]
      unavailable: number
    }
  | { kind: 'select'; path: string }
  | { kind: 'threads'; threads: { id: string; title: string; updated: number }[]; partial: boolean }
  | { kind: 'history'; messages: { label: string; text: string }[]; next: string | null }
  | { kind: 'error'; message: string }

export type Bridge = {
  agents(
    command: import('./agents/management').AgentCommand
  ): Promise<import('./agents/management').AgentResponse>
  onAgentChange(callback: (event: { approval?: boolean }) => void): () => void
  cloud: import('./cloud-types').CloudBridge
  incomingAgent(action: import('./a2a/desktop').Action): Promise<import('./a2a/desktop').PanelState>
  dshBrowse: (query: z.infer<typeof dshBrowse>) => Promise<DshView>
  phoneEnable: () => Promise<boolean>
  phoneInvite: (rotate: boolean) => Promise<import('./pwa/management').Invitation>
  phoneState: (refresh?: boolean) => Promise<import('./pwa/management').PhoneState>
  phoneDecision: (decision: import('./pwa/management').PhoneDecision) => Promise<boolean>
  projects: (
    cmd: import('./forum/catalog').LibraryCommand
  ) => Promise<import('./forum/catalog').LibraryResult>
  forum: (cmd: ForumCommand) => Promise<ForumResult>
  onForum: (fn: (event: { room: string; peer?: string; data?: ForumPacket }) => void) => () => void
  onAnnouncement(
    callback: (
      message: import('./phone-publisher').Broadcast
    ) => import('./pwa/agent-bridge').PublishState
  ): () => void
  onPhoneOpen: (callback: () => void) => () => void
  readHistory: (room: string) => Promise<Item[]>
  persist: (room: string, items: Item[]) => boolean
  runtime: () => Promise<RuntimeStatus>
  agentProxy: (agent: ProxyAgent, automatic?: boolean) => Promise<ProxyInfo>
  preferences: (
    options: Pick<RuntimeStatus, 'login' | 'notifications' | 'alerts'>
  ) => Promise<RuntimeStatus>
  onArrival: (cb: (arrival: Arrival, jump: boolean) => void) => () => void
  activity: (data: { title: string; online: number; pending: number; unread: number }) => void
  onVisibility: (cb: (visible: boolean) => void) => () => void
  onSettings: (cb: (action: 'net' | 'end') => void) => () => void
  onDelivery: (
    cb: (value: { room: string; id: string; state: 'queued' | 'unavailable' }) => void
  ) => () => void
  groupWork: (room: string, command: Record<string, unknown>) => Promise<unknown>
  archiveEnabled: (id: string) => Promise<boolean>
  archiveSync: (data: import('./archive').ArchiveSync) => Promise<boolean>
  archiveOpen: (id: string) => Promise<void>
  chooseWorkdir: () => Promise<string | undefined>
  openThread: (id: string) => Promise<void>
  roomWorkspace: (id: string, path: string, harness: boolean) => Promise<GrantResult>
  chooseCodex: (
    automatic?: boolean
  ) => Promise<{ preferred: string | null } | 'cancelled' | 'invalid' | 'write'>
  runAuto: (request: AutoInput) => Promise<AutoResult>
  onAccepted: (
    cb: (
      identity: Pick<AutoInput, 'room' | 'id' | 'device'> & { threadId?: string; progress?: Pulse }
    ) => void
  ) => () => void
  onNetwork: (cb: () => void) => () => void
  launchReady: () => Promise<void>
  launchFailed: () => Promise<boolean>
  updateStatus: () => Promise<UpdateState>
  setAutomaticUpdates: (enabled: boolean) => Promise<UpdateState>
  checkUpdate: (version?: string) => Promise<UpdateState>
  restartForUpdate: () => Promise<void>
  onUpdate: (cb: (state: UpdateState) => void) => () => void
  settings: (restoreSelfHosted?: boolean) => Promise<{
    version: string
    profile: Profile
    net: Network
    selfHosted?: { net: Network; warning?: string }
    relayWarning?: string
    windowsCodex?: boolean
    codexApp?: string | null
    openPhone?: boolean
  }>
  saveNet: (n: Network) => Promise<boolean>
  copy: (value: string) => Promise<void>
  openMessageLink: (url: string) => Promise<void>
  reset: (room: string) => Promise<void>
  roomList: () => Promise<RoomCard[]>
  roomRead: (id: string) => Promise<SavedRoom>
  roomSave: (room: SavedRoom, activate: boolean) => Promise<RoomCard[]>
  roomAuto: (id: string, enabled: boolean) => Promise<RoomCard[]>
  roomForget: (id: string) => Promise<RoomCard[]>
  mcpState: () => Promise<McpState>
  dispatchInfo: () => Promise<Registration>
  setDispatch: (enable: boolean) => Promise<Registration>
  onDispatch: (fn: (event: DispatchEvent) => Reply) => () => void
}
declare global {
  interface Window {
    desk: Bridge
  }
}
