import type { McpGrant } from './mcp-grant'
import type { DriverKind, Feature, Approval, RunState } from './contracts'
import type { PhoneAgentSettings, PhoneAgentUpdate } from './phone-types'
import type { ProxyChoice } from '../proxy-address'
export type RemotePreview = {
  discoveryRef: string
  name: string
  endpoint: string
  cardUrl: string
  version: string
  skills: string[]
  expires: number
}
export type ManagedAgent = {
  agentRef: string
  label: string
  kind: DriverKind
  source: 'desktop' | 'cli' | 'opencode' | 'qoder' | 'workbuddy' | 'custom' | 'remote'
  status: string
  enabled: boolean
  canDelegate: boolean
  retrying?: boolean
  features: Feature[]
  version?: string
  revision: number
  path?: string
  args?: string[]
  networkRef?: string
  proxy?: ProxyChoice
  proxyUnreadable?: boolean
  claudeRoute?: 'gateway' | 'oauth' | 'invalid'
  claudeGatewayReady?: boolean
  qualification?: { text: boolean; stop: boolean; project?: boolean }
  workspace?: string
  remote?: Omit<RemotePreview, 'discoveryRef' | 'expires'> & { alias: string; status: string }
}
export type MemberGrant = {
  mcp?: McpGrant
  principal: string
  name: string
  revision: number
  mode: 'off' | 'groupRead' | 'local' | 'remoteText'
  agentRef?: string
  workspace?: string
  available: boolean
}
export type ManagedGroup = {
  mode?: import('../protocol').GroupMode
  personal?: boolean
  revision?: number
  mcp?: McpGrant
  agentRef?: string
  id: string
  title: string
  root: string
}
export type ManagedRun = {
  timing?: { last: RunState; durations: Partial<Record<RunState, number>> }
  runId: string
  agentRef: string
  label: string
  entry: 'group' | 'phone' | 'local'
  source: string
  at: number
  state: RunState
  error?: string
  answer?: string
  canCancel: boolean
  canQuery: boolean
  canSupplement: boolean
}
export type PendingApproval = Approval & {
  runId: string
  agentRef: string
  source: string
  label: string
}
export type AgentState = {
  installed?: string[]
  rollout?: ReturnType<typeof import('./rollout').agentRollout>
  holds?: { id: string; label: string; at: number; pid: number }[]
  agents: ManagedAgent[]
  groups: ManagedGroup[]
  phone: PhoneAgentSettings
  approvals: PendingApproval[]
  runs: ManagedRun[]
  outbound: boolean
  inboundRunning: boolean
}
export type AgentResponse = {
  mcpServers?: string[]
  mcpCatalog?: McpGrant
  ok: boolean
  state?: AgentState
  preview?: RemotePreview
  path?: string
  message?: string
  error?: string
}
export type AgentCommand =
  | { op: 'status' }
  | { op: 'groupTools'; groupId: string; revision: number; mcp?: McpGrant }
  | { op: 'mcpServers' }
  | { op: 'mcpTools'; server: string }
  | { op: 'confirmStopped'; id: string }
  | { op: 'detectProgram'; label: string }
  | { op: 'choose'; target: 'program' | 'workspace' }
  | {
      op: 'register'
      kind: 'codex' | 'claude' | 'acp'
      source: 'cli' | 'opencode' | 'qoder' | 'workbuddy' | 'custom'
      label: string
      path: string
      args?: string[]
      networkRef: 'direct' | 'codex'
      proxy?: ProxyChoice
      agentRef?: string
    }
  | { op: 'discover'; address: string; proxy?: ProxyChoice }
  | { op: 'setProxy'; agentRef: string; revision: number; proxy: ProxyChoice }
  | {
      op: 'saveRemote'
      discoveryRef: string
      label: string
      alias: string
      token: string
      proxy?: ProxyChoice
      agentRef?: string
    }
  | { op: 'probe' | 'remove'; agentRef: string }
  | { op: 'projectMode'; agentRef: string; revision: number; enabled: boolean }
  | { op: 'setEnabled'; agentRef: string; enabled: boolean }
  | { op: 'setOutbound'; enabled: boolean }
  | { op: 'workspace'; agentRef: string; path: string }
  | { op: 'trial'; agentRef: string; text: string }
  | { op: 'decide'; runId: string; approvalId: string; decision: 'allowOnce' | 'deny' }
  | { op: 'cancel' | 'query'; runId: string }
  | { op: 'supplement'; runId: string; text: string }
  | PhoneGrantCommand
export type PhoneGrantCommand = { op: 'phoneGrant'; update: PhoneAgentUpdate }
