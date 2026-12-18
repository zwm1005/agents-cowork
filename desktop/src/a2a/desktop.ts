import type { State } from '../tasks/model'
import type { Turn } from './contract'

export type Action =
  | { op: 'status' | 'stop' | 'check' | 'choose' }
  | { op: 'tasks'; page?: number }
  | { op: 'start'; port: number; publicOrigin: string }
  | { op: 'issue'; name: string; days: number }
  | { op: 'revoke'; id: string }
  | { op: 'detail' | 'cancel'; caller: string; id: string }

export type Incoming = {
  id: string
  caller: string
  name: string
  state: State
  updatedAt: number
  preview: string
  pending?: boolean
  history?: Turn[]
  result?: string
}
export type PanelState = {
  running: boolean
  port: number
  publicOrigin: string
  root?: string
  card?: string
  callers: { id: string; name: string; expires: number }[]
  tasks?: Incoming[]
  more?: boolean
  detail?: Incoming
  error?: string
  note?: string
}
