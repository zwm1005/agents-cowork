import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { phoneKind, type PhoneDevice } from './management'
import type { PhoneAgentPage } from '../agents/phone-types'

const id = z.string().regex(/^[a-f0-9]{64}$/)
const command = {
  op: z.literal('agents'),
  protocol: z.literal('remoteTextV1'),
  ts: z.number().int(),
}
const job = { ...command, epoch: z.uuid(), ticket: z.uuid() }
export const phoneAgentRequest = z.discriminatedUnion('action', [
  z.strictObject({ ...command, action: z.literal('list') }),
  z.strictObject({ ...command, action: z.literal('view'), epoch: z.uuid(), targetId: id }),
  z.strictObject({
    ...job,
    action: z.literal('start'),
    targetId: id,
    text: z
      .string()
      .max(4000)
      .refine((text) => !!text.trim() && !text.includes('\0')),
    supplement: z.boolean().optional(),
    resumeTicket: z.uuid().optional(),
  }),
  z.strictObject({ ...job, action: z.literal('decide'), approvalId: z.uuid(), allow: z.boolean() }),
  z.strictObject({ ...job, action: z.enum(['query', 'cancel']) }),
])
const announcement = { op: z.literal('announce'), ts: z.number().int() }
export const announceRequest = z.union([
  z.strictObject({ ...announcement, action: z.literal('destinations') }),
  z.strictObject({
    ...announcement,
    action: z.literal('browse'),
    search: z.string().max(100).optional(),
  }),
  z.strictObject({
    ...announcement,
    action: z.literal('history'),
    destination: id,
    search: z.string().max(100).optional(),
    author: z.string().max(64).optional(),
    offset: z.number().int().min(0).max(1000000).optional(),
  }),
  z.strictObject({
    ...announcement,
    action: z.literal('dispatch'),
    destination: id,
    requestId: z.uuid(),
    body: z.string().trim().min(1).max(2400),
    targets: z.array(id).min(1).max(8),
  }),
  z.strictObject({
    ...announcement,
    action: z.literal('publish'),
    destination: id,
    requestId: z.uuid(),
    body: z
      .string()
      .trim()
      .min(1)
      .max(2400)
      .refine((s) => !/[\0\u202a-\u202e\u2066-\u2069]/u.test(s) && !/^[@＠]/u.test(s)),
  }),
])
export type PublishState = 'published' | 'some' | 'noPeers' | 'uncertain'
export type GroupLine = { key: string; by: string; text: string; at: number; mentioned?: boolean }
export type MobileGroup = {
  key: string
  label: string
  personal?: boolean
  latest?: GroupLine
  mentionAt?: number
  match?: GroupLine
}
export type MobilePage = {
  members: string[]
  agents: { key: string; name: string; owner: string }[]
  lines: GroupLine[]
  more: boolean
  postKey?: string
  active: string[]
}
export type AnnounceRequest = z.infer<typeof announceRequest>
export function permissionFor(
  d: Pick<PhoneDevice, 'reading' | 'posting' | 'dispatching'>,
  req: AnnounceRequest
) {
  if (req.action === 'history' || req.action === 'browse') {
    return d.reading
  }
  if (req.action === 'dispatch') {
    return d.dispatching && d.reading
  }
  return d.posting
}
export type AnnounceReply =
  | { groups: MobileGroup[] }
  | { page: MobilePage }
  | { accepted: true }
  | { choices: { key: string; label: string }[] }
  | { outcome: PublishState }
export type PublishHandler = (
  scope: string,
  req: z.infer<typeof announceRequest>,
  valid: () => boolean,
  grants?: Pick<PhoneDevice, 'posting' | 'dispatching'>
) => Promise<AnnounceReply | { error: 'expired' | 'denied' | 'unavailable' }>
const device = z.strictObject({
  posting: z.uuid().optional(),
  reading: z.uuid().optional(),
  dispatching: z.uuid().optional(),
  id,
  account: z.string().regex(/^\d{1,24}$/),
  boundAt: z.number().int().positive(),
  kind: phoneKind.optional(),
  pairing: z.uuid().optional(),
})
export const agentEnvelope = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('sync'), devices: z.array(device).max(8) }),
  z.strictObject({ type: z.literal('request'), device, request: phoneAgentRequest }),
  z.strictObject({ type: z.literal('announce'), device, request: announceRequest }),
])
export type PairedDevice = z.infer<typeof device>
export type PhoneEnvelope = z.infer<typeof agentEnvelope>
export type AgentReply =
  PhoneAgentPage | AnnounceReply | { error: 'denied' | 'busy' | 'unavailable' | 'expired' }
export type PhoneBridge = {
  handle: (message: PhoneEnvelope) => Promise<AgentReply>
  close: () => void
}
export function pairedDevice(d: PhoneDevice) {
  return device.parse({
    id: d.id,
    account: d.account,
    boundAt: d.boundAt,
    kind: d.kind,
    pairing: d.pairing,
    posting: d.posting,
    reading: d.reading,
    dispatching: d.dispatching,
  })
}
export function syncDevices(bridge: PhoneBridge | undefined, devices: PhoneDevice[]) {
  if (bridge) {
    void bridge
      .handle({ type: 'sync', devices: devices.filter((d) => d.boundAt).map(pairedDevice) })
      .then((reply) => {
        if ('error' in reply) {
          bridge.close()
        }
      })
      .catch(() => bridge.close())
  }
}

// 仅托管的 Mac 子进程使用。桌面失联即拒绝新请求，不尝试 HTTP 或落盘重发。
export function managedAgentBridge(): PhoneBridge {
  const requests = new Map<string, (reply: AgentReply) => void>()
  let closed = false
  function receive(message: { phoneAgentReply?: string; reply?: AgentReply }) {
    if (typeof message?.phoneAgentReply === 'string' && message.reply) {
      requests.get(message.phoneAgentReply)?.(message.reply)
    }
  }
  function close() {
    closed = true
    process.off('message', receive)
    process.off('disconnect', close)
    for (const finish of requests.values()) {
      finish({ error: 'unavailable' })
    }
  }
  process.on('message', receive)
  process.once('disconnect', close)
  return {
    close,
    handle(message) {
      return new Promise<AgentReply>((resolve) => {
        if (
          closed ||
          !process.send ||
          !process.connected ||
          (message.type !== 'sync' && requests.size >= 32)
        ) {
          resolve({ error: 'unavailable' })
          return
        }
        const id = randomUUID()
        const timer = setTimeout(() => finish({ error: 'unavailable' }), 15000)
        function finish(reply: AgentReply) {
          clearTimeout(timer)
          requests.delete(id)
          resolve(reply)
        }
        requests.set(id, finish)
        process.send({ phoneAgentRequest: id, message }, (error: Error | null) => {
          if (error) {
            finish({ error: 'unavailable' })
          }
        })
      })
    },
  }
}
