import type { Approval, RunState } from './contracts'

export type PhoneTarget = {
  targetId: string
  agentRef: string
  label: string
  target: 'local' | 'remoteText'
  destination?: string
  workspaceLabel?: string
}
export type PhoneGrant = { targetId: string; mode: 'view' | 'execute' }
export type PhoneAgentUpdate = {
  id: string
  boundAt: number
  revision: number
  grants: PhoneGrant[]
}
export type PhoneAgentSettings = {
  connected: boolean
  devices: (PhoneAgentUpdate & { account: string; kind?: string })[]
  targets: PhoneTarget[]
}

// 手机线协议只传已授权目标的临时清单和本设备的请求号。
export type PhoneAgentJob = {
  ticket: string
  targetId: string
  state: RunState
  text: string
  approval?: Approval
  canQuery?: boolean
  canSupplement?: boolean
  canResume?: boolean
  busy?: boolean
}
export type PhoneAgentPage = {
  epoch: string
  items: (Omit<PhoneTarget, 'agentRef'> & PhoneGrant)[]
  job?: PhoneAgentJob
  last?: { targetId: string; text: string; at: number }
}
