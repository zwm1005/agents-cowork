import type { Message, State, Task } from '../tasks/model'

// 传输适配器只接收已绑定调用者的接口。身份、目录和执行权限不能从报文传入。
export class RpcFault extends Error {
  constructor(readonly code: number) {
    super('A2A request failed')
  }
}

export type Turn = { role: 'user' | 'agent'; text: string; messageId: string }
export type Snapshot = { task: Task; history: Turn[] }
export type Direct = { messageId: string; contextId: string; text: string }
export type Query = {
  contextId?: string
  state?: State
  after?: number // UTC 毫秒
  cursor?: string
  limit?: number
  historyLength?: number
  includeArtifacts?: boolean
}
export interface Api {
  readonly principal?: string
  valid(): boolean
  send(
    message: Message,
    immediately: boolean,
    signal: AbortSignal,
    historyLength?: number
  ): Promise<Snapshot | { direct: Direct }>
  get(id: string, historyLength?: number): Snapshot
  list(query: Query): { items: Snapshot[]; cursor?: string; total: number }
  cancel(id: string): Promise<Snapshot>
}

export type Runner = (input: {
  root: string
  history: Turn[] // 包含本次请求，按时间升序
  references: string[] // 同一授权范围内引用的已完成任务文本产物
  signal: AbortSignal
}) => Promise<{
  state: 'COMPLETED' | 'INPUT_REQUIRED' | 'FAILED' | 'REJECTED'
  text: string
}>
