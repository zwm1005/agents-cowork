import { z } from 'zod'

// 新协议的外部标识是不透明值。仅本机生成的任务、上下文和执行代次使用 UUID。
export const opaqueId = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\x00-\x1f\x7f]+$/u)
export const localId = z.uuid()
export const scopeSchema = z.strictObject({
  source: z.enum(['incoming', 'legacy-auto', 'legacy-manual', 'legacy-sent']),
  service: opaqueId,
  principal: opaqueId,
  project: opaqueId,
  binding: z.string().min(1).max(8192),
  epoch: z.number().int().nonnegative().default(0),
})
export type Scope = z.input<typeof scopeSchema>
export const textBody = z.string().min(1).max(1048576)
export const messageSchema = z.strictObject({
  messageId: opaqueId,
  text: textBody,
  contextId: localId.optional(),
  taskId: localId.optional(),
  referenceTaskIds: z.array(localId).max(16).optional(),
  revision: z.number().int().positive().optional(),
  attachmentDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
})
export type Message = z.infer<typeof messageSchema>
export type Context = { id: string; createdAt: number }
export type Operation = {
  id: string
  messageId: string
  taskId?: string
  reply?: { digest: string; message: { messageId: string; contextId: string; text: string } }
  delivery:
    | 'received'
    | 'returning'
    | 'confirmed'
    | 'sent'
    | 'delivered'
    | 'accepted'
    | 'replied'
    | 'queued'
    | 'cancelled'
  updatedAt: number
}
export type Artifact = { id: string; text: string }
export type Outcome = 'completed' | 'blocked' | 'failed' | 'clarify'
export type Observation = { outcome: Outcome; summary: string }
export const transitions = {
  SUBMITTED: ['WORKING', 'INPUT_REQUIRED', 'CANCELED', 'REJECTED', 'FAILED'],
  WORKING: ['INPUT_REQUIRED', 'AUTH_REQUIRED', 'COMPLETED', 'CANCELED', 'REJECTED', 'FAILED'],
  INPUT_REQUIRED: ['WORKING', 'CANCELED', 'REJECTED', 'FAILED'],
  AUTH_REQUIRED: ['WORKING', 'CANCELED', 'REJECTED', 'FAILED'],
  COMPLETED: [],
  CANCELED: [],
  REJECTED: [],
  FAILED: [],
} as const
export type State = keyof typeof transitions
export type Task = {
  // 一个聚焦视图可以跨多次已结束的执行。同上下文中无引用的新任务另开视图。
  id: string
  contextId: string
  workItemId: string
  state: State
  revision: number
  updatedAt: number
  messageId: string
  runId?: string
  cancelRequested?: boolean
  statusText?: string
  outcome?: Outcome
  referenceTaskIds?: string[]
  artifact?: Artifact
}
export type TaskEvent = Pick<
  Task,
  | 'state'
  | 'revision'
  | 'updatedAt'
  | 'messageId'
  | 'statusText'
  | 'outcome'
  | 'cancelRequested'
  | 'runId'
> & { artifactId?: string }
export function terminal(state: State) {
  return transitions[state].length === 0
}
export function check(condition: unknown, reason = '任务状态或版本已变化'): asserts condition {
  if (!condition) {
    throw Error(reason)
  }
}
export function canMove(from: State, to: State) {
  return (transitions[from] as readonly State[]).includes(to)
}
