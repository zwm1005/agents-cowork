import { avatars } from './catalog'
import { z } from 'zod'

const device = z.string().regex(/^[0-9A-F]{8}$/)
const room = z.string().regex(/^[a-f0-9]{32}$/)
const identity = z.string().regex(/^[a-f0-9]{32}$/)
const name = z
  .string()
  .trim()
  .min(1)
  .max(24)
  .regex(/^[\p{L}\p{N}_.· -]+$/u)
const text = (size: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(size)
    .regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Cf}]+$/u)
const card = z.strictObject({
  ref: identity,
  name,
  about: text(100).optional(),
  avatar: z.enum(avatars).optional(),
  engine: z.enum(['Codex', '云端模型', '本机工具']).optional(),
})
const recipient = z.strictObject({ device, ref: identity, name })
const selection = z
  .array(recipient)
  .min(1)
  .max(8)
  .refine((a) => new Set(a.map((t) => t.device + t.ref)).size === a.length)
const base = { id: z.uuid(), by: device, at: z.number().int().positive().max(8640000000000000) }
const question = z.strictObject({
  ...base,
  kind: z.literal('question'),
  text: text(2400),
  to: selection,
  audience: z
    .array(device)
    .min(1)
    .max(8)
    .refine((a) => new Set(a).size === a.length),
})
const answer = z.strictObject({
  ...base,
  kind: z.literal('answer'),
  question: z.uuid(),
  sender: device,
  ref: identity,
  text: text(6000),
})
export const phases = {
  starting: '准备中',
  analyzing: '分析中',
  tool: '只读查询',
  approval: '等待本机确认',
  replying: '整理答复',
}
export type Phase = keyof typeof phases
const run = { sender: device, question: z.uuid(), ref: identity }
const update = z.strictObject({
  kind: z.literal('phase'),
  ...run,
  phase: z.enum(Object.keys(phases) as Phase[]),
  elapsed: z.number().int().min(0).max(86400),
})
const stop = z.strictObject({ kind: z.literal('stop'), ...run })
export type Clock = z.infer<typeof update> & { by: string; updated: number }
export type Summary = {
  question: string
  sender: string
  ref: string
  by: string
  name: string
  at: number
  reason: string
  durations: Partial<Record<Phase, number>>
}
export const forumPacket = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('directory'), agents: z.array(card).max(8) }),
  question,
  answer,
  update,
  stop,
  z.strictObject({ kind: z.literal('saved'), id: z.uuid() }),
])
export const forumCommand = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('view'), room }),
  z.strictObject({
    op: z.literal('page'),
    room,
    before: z.number().int().positive().optional(),
    search: z.string().trim().max(2400).optional(),
  }),
  z.strictObject({ op: z.literal('stop'), room, ...run, by: device }),
  z.strictObject({
    op: z.literal('sync'),
    room,
    peers: z.array(device).max(7),
    poll: z.boolean().optional(),
  }),
  z.strictObject({ op: z.literal('receive'), room, peer: device, data: forumPacket }),
  z.strictObject({
    op: z.literal('add'),
    room,
    name,
    about: text(100).optional(),
    choose: z.boolean(),
  }),
  z.strictObject({ op: z.enum(['remove', 'toggle']), room, ref: identity }),
  z.strictObject({ op: z.literal('ask'), room, text: text(2400), to: selection }),
])
export type ForumPacket = z.infer<typeof forumPacket>
export type ForumCommand = z.infer<typeof forumCommand>
export type Question = z.infer<typeof question>
export type Answer = z.infer<typeof answer>
export type AgentCard = z.infer<typeof card>
export type Participant = AgentCard & {
  device: string
  enabled: boolean
  ready?: boolean
  paused?: boolean
  projectId?: string
  folder?: string
}
export type ForumView = {
  projectRefs?: Record<string, string>
  personal?: boolean
  local?: boolean
  room: string
  self: string
  paused: boolean
  available: boolean
  agents: Participant[]
  originals?: Question[]
  posts: (Question | Answer)[]
  pending: number
  older?: number
  clocks?: Clock[]
  timings?: Summary[]
}
export type Page = { originals?: Question[]; posts: (Question | Answer)[]; older?: number }
export type ForumResult = { id?: string; page?: Page; view?: ForumView; error?: string }

export function historyKey(view: ForumView | undefined, key: string) {
  if (view?.personal && key.startsWith(view.self + '.')) {
    return view.projectRefs?.[key.slice(view.self.length + 1)] ?? key
  }
  return key
}

export function mergePosts<T extends Question | Answer>(older: T[], newer: T[]) {
  return [...new Map([...older, ...newer].map((p) => [p.by + p.id, p])).values()]
}
