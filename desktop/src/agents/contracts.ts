import { z } from 'zod'

// 身份由受信的入口提供。消息和手机请求都不能自行指定 principal、scopeId 和 grantRevision。
export const driverKind = z.enum(['codex', 'dsh', 'claude', 'acp', 'a2a'])
export type DriverKind = z.infer<typeof driverKind>
export const feature = z.enum([
  'start',
  'resume',
  'history',
  'stream',
  'cancel',
  'approval',
  'image',
  'steer',
  'fork',
  'shared',
  'isolatedAnalysis',
  'remoteText',
  'taskQuery',
  'supplement',
  'outboundConfirm',
])
export type Feature = z.infer<typeof feature>
export const ref = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[\w.@:-]+$/)
const identity = {
  principal: ref,
  scopeId: ref,
  grantRevision: z.number().int().nonnegative(),
}
export const executionContext = z.strictObject({
  ...identity,
  entry: z.enum(['group', 'phone', 'local']),
})
export const trustedContext = z.strictObject({
  ...identity,
  entry: z.enum(['group', 'phone', 'local', 'board', 'a2aInbound']),
})
export type TrustedContext = z.infer<typeof trustedContext>
export type ExecutionContext = z.infer<typeof executionContext>
const text = z
  .string()
  .min(1)
  .max(65536)
  .refine((value) => value.trim().length > 0 && !value.includes('\0'))
const message = { requestId: ref, text }
export const runRequest = z.discriminatedUnion('target', [
  z.strictObject({
    ...message,
    agentRef: ref,
    target: z.literal('local'),
    workspaceRef: ref,
    sessionRef: ref.optional(),
    imageRef: ref.optional(),
  }),
  z.strictObject({
    ...message,
    agentRef: ref,
    target: z.literal('remoteText'),
    continuationRef: ref.optional(),
  }),
])
export type RunRequest = z.infer<typeof runRequest>
export type LocalRequest = Extract<RunRequest, { target: 'local' }>
export type RemoteRequest = Extract<RunRequest, { target: 'remoteText' }>

const snippets = z.array(z.string().max(1100)).max(6).optional()
const history = z
  .array(
    z.strictObject({
      question: z.string().max(65536),
      reply: z.string().max(65536),
    })
  )
  .max(32)
  .optional()
export const analysisRequest = z.discriminatedUnion('purpose', [
  z.strictObject({
    ...message,
    purpose: z.literal('intent'),
    history,
    imageRef: ref.optional(),
    projectMode: z.boolean().optional(),
  }),
  z.strictObject({
    ...message,
    purpose: z.literal('groupRead'),
    history,
    snippets,
    imageRef: ref.optional(),
  }),
  z.strictObject({ ...message, purpose: z.literal('boardDraft') }),
  z.strictObject({
    ...message,
    purpose: z.literal('incoming'),
    snippets,
    history,
    references: z.array(z.string().max(2000)).max(16).optional(),
  }),
])
export type AnalysisRequest = z.infer<typeof analysisRequest>
export function acceptsAnalysis(ctx: TrustedContext, req: AnalysisRequest) {
  switch (req.purpose) {
    case 'intent':
    case 'groupRead':
      return ctx.entry === 'group'
    case 'incoming':
      return ctx.entry === 'a2aInbound'
    case 'boardDraft':
      return ctx.entry === 'board'
  }
}
export const decision = z.strictObject({
  intent: z.enum(['chat', 'question', 'unclear', 'manual', 'task']),
  question: z.string(),
  chatReply: z.string(),
})
export const analysis = z.strictObject({
  outcome: z.enum(['completed', 'blocked', 'clarify']),
  summary: z.string().min(1),
})
export type AnalysisResult = z.infer<typeof decision> | z.infer<typeof analysis>

export const runState = z.enum([
  'queued',
  'starting',
  'running',
  'approval',
  'stopping',
  'inputRequired',
  'authRequired',
  'rejected',
  'completed',
  'failed',
  'cancelled',
  'unknown',
])
export type RunState = z.infer<typeof runState>
export type Snapshot = { runId: string; state: RunState; seq: number; errorCode?: string }
export type Answer = {
  outcome: 'answer' | 'clarify' | 'manual' | 'chat'
  text: string
}
export type AgentInfo = {
  agentRef: string
  kind: DriverKind
  label: string
  features: readonly Feature[]
}
export type Approval = { approvalId: string; expires: number } & (
  | { action: 'tool'; summary: string }
  | { action: 'outboundText'; destination: string; text: string }
)
export type RunEvent = Snapshot &
  (
    | { kind: 'state' }
    | { kind: 'text'; delta: string }
    | ({ kind: 'approval' } & Approval)
    | ({ kind: 'result' } & Answer)
    | { kind: 'analysis'; result: AnalysisResult }
  )
export type Decision = 'allowOnce' | 'deny'
export interface AgentService {
  list(ctx: TrustedContext): Promise<readonly AgentInfo[]>
  run(ctx: ExecutionContext, req: RunRequest): Promise<Snapshot>
  analyze(ctx: TrustedContext, req: AnalysisRequest): Promise<Snapshot>
  read(ctx: TrustedContext, runId: string): Promise<Snapshot>
  events(ctx: TrustedContext, runId: string, after: number): AsyncIterable<RunEvent>
  decide(
    ctx: TrustedContext,
    runId: string,
    approvalId: string,
    decision: Decision
  ): Promise<Snapshot>
  cancel(ctx: TrustedContext, runId: string): Promise<Snapshot>
}
