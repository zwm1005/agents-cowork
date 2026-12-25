import type { DisplayMessage } from './execution-types'

// 手机只接收本设备的会话引用和展示字段。原始工作目录、RPC ID 与调用参数留在 Mac。
export type Approval = {
  id: string
  kind: 'command' | 'file' | 'permissions'
  title: string
  detail: string
  expires: number
}
export type RemoteJob = {
  provider?: 'codex' | 'dsh'
  id: string
  project: string
  thread?: string
  forkFromJob?: string
  forkedFrom?: string
  canFork?: boolean
  queue?: 'waiting' | 'checking' | 'accepted' | 'withdrawn'
  busyReason?: 'unsupported' | 'no_connection' | 'not_loaded'
  turn?: string
  state: 'starting' | 'running' | 'approval' | 'completed' | 'stopped' | 'failed'
  prompt: string
  output: string
  messages?: DisplayMessage[]
  canSteer?: boolean
  acceptedGuidance?: string[]
  approval?: Approval
  error?: string
  updated: number
}
export type RemoteState = {
  queue?: string[]
  readable?: string[]
  remote: string[]
  job?: RemoteJob
  epoch: string
}
