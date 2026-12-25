import { pulse, progressInfo } from './tasks/activity'
import { z } from 'zod'
import {
  Reception,
  inboxItem,
  messageItem,
  receiverQueries,
  receiverResponses,
  type OutboundReceipt,
} from './reception'
import { taskID, projectID, cleanID, type Item, nickname, presence, replyText } from './protocol'

const device = z.string().regex(/^[0-9A-F]{8}$/)
const description = z.string().trim().min(1).max(2400)
export const recipient = z
  .string()
  .min(1)
  .max(17)
  .describe('群里请填 @昵称，必须与用户指定的人完全匹配')
  .optional()
const queueIfOffline = z
  .boolean()
  .optional()
  .describe('用户允许对方重连后投递时填 true。status 和 assign 使用相同的值。')
export const statusInput = z.strictObject({ target: recipient, queueIfOffline })
export const assignment = z.strictObject({
  target: recipient,
  queueIfOffline,
  replyTo: taskID
    .optional()
    .describe(
      '补充信息或继续追问时，填写上一条已收到回复的私信编号。保持原收件人并使用新 ticket。'
    ),
  device: device.describe('当前连接的对方设备编号，取自 cowork_status'),
  project: projectID.describe('双方已选择的项目标识，不传路径'),
  ticket: taskID.describe('本次 cowork_status 返回的发送凭据，同时是消息编号。重试沿用同一编号'),
  text: description.describe('仅发送用户授权转交的内容。不得自动附加本机文件或凭证'),
})
export const lookup = z.strictObject({ id: taskID })
export const query = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('heartbeat') }),
  z.strictObject({ op: z.literal('members') }),
  z.strictObject({ op: z.literal('status'), ...statusInput.shape }),
  z.strictObject({
    op: z.literal('assign'),
    ...assignment.shape,
    originThread: z.uuid().optional(),
  }),
  z.strictObject({
    op: z.literal('task'),
    ...lookup.shape,
    withProgress: z.literal(true).optional(),
  }),
  ...receiverQueries,
])
export type Query = z.infer<typeof query>
export const response = z.union([
  ...receiverResponses,
  z.strictObject({ alive: z.literal(true) }),
  z.strictObject({ project: projectID, members: z.array(presence).max(8) }),
  z.strictObject({
    project: projectID,
    tasks: z.array(inboxItem.extend({ device, name: nickname, session: taskID })).max(4),
    messages: z.array(messageItem.extend({ device, name: nickname, session: taskID })).max(4),
    nextAfter: taskID.optional(),
  }),
  z.strictObject({ error: z.string().max(200) }),
  z.strictObject({ connected: z.literal(false) }),
  z.strictObject({
    connected: z.boolean(),
    queueIfOffline: z.literal(true).optional(),
    project: projectID,
    device,
    ticket: taskID,
    validSeconds: z.literal(120),
  }),
  z.strictObject({
    id: taskID,
    project: projectID,
    device,
    state: z.enum(['queued', 'cancelled', 'sent', 'delivered', 'accepted', 'replied']),
    progress: pulse.safeExtend({ age: z.number().nonnegative(), stale: z.boolean() }).optional(),
    untrustedReply: replyText.optional(),
  }),
])
export type Reply = z.infer<typeof response>
export function sentState(item: Item) {
  return item.result
    ? ('replied' as const)
    : item.accepted
      ? ('accepted' as const)
      : item.ack
        ? ('delivered' as const)
        : item.cancelled
          ? ('cancelled' as const)
          : item.queued
            ? ('queued' as const)
            : ('sent' as const)
}
export type DispatchEvent = { nonce: string; query: Query; deadline: number }
export type Registration = {
  mode: 'off' | 'on' | 'upgrade' | 'conflict' | 'unavailable'
  path: string
}
export type Outgoing =
  { type: 'task'; project: string; id: string; text: string; replyTo?: string } | OutboundReceipt

// 每次 WebRTC 配对独立持有凭据。断开后销毁，不能跨连接重放。
export class DispatchSession {
  private tickets = new Map<string, number>()
  private sent = new Set<string>()
  readonly reception: Reception
  constructor(
    private project: string,
    private device: string
  ) {
    this.reception = new Reception(project, device)
  }
  handle(q: Query, items: Item[], post: (m: Outgoing) => void): Reply {
    if (
      q.op === 'members' ||
      q.op === 'heartbeat' ||
      ((q.op === 'assign' || q.op === 'status') && q.target)
    ) {
      return { error: '当前是双人会话，@昵称 指派仅用于协作群。' }
    }
    if (
      q.op === 'inbox' ||
      q.op === 'classify' ||
      q.op === 'accept' ||
      q.op === 'progress' ||
      q.op === 'complete'
    ) {
      return this.reception.handle(q, items, post)
    }
    const { project, device } = this
    if (q.op === 'status') {
      for (const [id, expires] of this.tickets) {
        if (expires <= Date.now() || this.tickets.size >= 64) {
          this.tickets.delete(id)
        }
      }
      const ticket = cleanID()
      this.tickets.set(ticket, Date.now() + 120000)
      return { connected: true, project, device, ticket, validSeconds: 120 }
    }
    const id = q.op === 'assign' ? q.ticket : q.id
    const item = items.find((m) => m.id === id)
    if (q.op === 'assign' && (q.device !== device || q.project !== project)) {
      return { error: '设备或项目不匹配，未派单。请核对当前连接。' }
    }
    if (
      item &&
      this.sent.has(id) &&
      item.mine &&
      item.type === 'task' &&
      item.project === project
    ) {
      if (q.op === 'assign' && (item.text !== q.text || item.replyTo !== q.replyTo)) {
        return { error: '该编号已派发其他内容，未重复发送。' }
      }
      return {
        id,
        project,
        device,
        state: sentState(item),
        ...(q.op === 'task' && q.withProgress && item.progress && !item.result
          ? { progress: progressInfo(item.progress) }
          : {}),
        ...(item.result && q.op === 'task' ? { untrustedReply: item.result } : {}),
      }
    }
    if (q.op === 'task') {
      return { error: '本次连接中查不到此 MCP 任务，不能据此判断是否已送达。' }
    }
    if (item || (this.tickets.get(id) ?? 0) <= Date.now()) {
      return { error: '派单凭据已过期或连接已变更。请重新查看连接并核对收件人。' }
    }
    post({ type: 'task', project, id, text: q.text, ...(q.replyTo ? { replyTo: q.replyTo } : {}) })
    this.sent.add(id)
    this.tickets.delete(id)
    return { id, project, device, state: 'sent' }
  }
}
