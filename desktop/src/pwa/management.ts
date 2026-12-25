import { z } from 'zod'

// 手机端的设备类型只用于展示。身份由 Mac 根据账号和设备公钥计算。
export const phoneKind = z.enum(['iPhone', 'iPad', 'Android', '浏览器'])
const id = z.string().regex(/^[a-f0-9]{64}$/)
export const pairingCode = z.string().regex(/^[0-9]{8}$/)
const instant = z.number().int().positive()
export const invitation = z.strictObject({
  code: pairingCode,
  expires: instant,
  label: z.string().regex(/^[A-F0-9]{6}$/),
})
export type Invitation = z.infer<typeof invitation>
export const workspaceLimit = 1024
// 缩减旧共享范围需要回送完整的旧清单，管理请求和响应采用相同上限。
export const adminMessageLimit = 2 * 1024 * 1024
// 历史只读范围来自旧版全量目录。允许读取及缩减，新增选择、执行授权仍受上限约束。
const existingRead = z.array(id).refine((rows) => new Set(rows).size === rows.length)
const fingerprints = z
  .array(id)
  .max(workspaceLimit)
  .refine((rows) => new Set(rows).size === rows.length)
const workspace = z.object({
  fingerprint: id,
  name: z.string(),
  directoryHint: z.string(),
})
const identity = z.object({
  id,
  account: z.string().regex(/^\d{1,24}$/),
  kind: phoneKind.optional(),
})
// DeepSeek 的只读范围和执行权限都要按设备显式授权，不继承 Codex 的配对范围。
const dshAccess = z
  .strictObject({ read: fingerprints, remote: fingerprints })
  .refine((scope) => scope.remote.every((id) => scope.read.includes(id)))
export const phoneDevice = identity.extend({
  boundAt: instant.optional(),
  pairing: z.uuid().optional(),
  posting: z.uuid().optional(),
  reading: z.uuid().optional(),
  dispatching: z.uuid().optional(),
  remote: fingerprints.optional(),
  queue: fingerprints.optional(),
  read: existingRead.optional(),
  dsh: dshAccess.optional(),
})
const request = identity.extend({ code: pairingCode, expires: instant, approved: z.boolean() })
export const phoneList = z.object({
  queueAvailable: z.boolean().optional(),
  postingAvailable: z.boolean().optional(),
  connected: z.boolean().optional(),
  desktopReuse: z.enum(['detected', 'unavailable', 'unsupported']).optional(),
  projects: z.number().int().nonnegative(),
  pending: z.array(request).max(20),
  devices: z.array(phoneDevice).max(8),
  dshWorkspaces: z.array(workspace).max(workspaceLimit).optional(),
  dshStatus: z.enum(['ready', 'offline', 'unavailable']).optional(),
  shareToken: z.uuid().optional(),
  candidates: z.array(workspace).optional(),
  defaultRead: existingRead.optional(),
  workspaces: z
    .array(workspace)
    .refine((rows) => new Set(rows.map((w) => w.fingerprint)).size === rows.length)
    .optional(),
})

export const phoneDecision = z.union([
  z.strictObject({
    action: z.literal('share'),
    id,
    boundAt: instant,
    pairing: z.uuid().optional(),
    token: z.uuid(),
    previous: existingRead,
    read: fingerprints,
    remote: fingerprints,
  }),
  z.strictObject({
    action: z.literal('posting'),
    permission: z.enum(['reading', 'dispatching']).optional(),
    id,
    boundAt: instant,
    pairing: z.uuid(),
    previous: z.uuid().optional(),
    allow: z.boolean(),
  }),
  z.strictObject({ action: z.enum(['approve', 'deny']), id, code: pairingCode, expires: instant }),
  z.strictObject({ action: z.literal('revoke'), id, boundAt: instant.optional() }),
  z.strictObject({
    action: z.literal('dsh'),
    id,
    boundAt: instant,
    previous: dshAccess,
    next: dshAccess,
  }),
  z.strictObject({
    action: z.literal('remote'),
    id,
    boundAt: instant,
    previous: fingerprints,
    previousQueue: fingerprints.optional(),
    queue: fingerprints.optional(),
    remote: fingerprints,
  }),
])
export type DshAccess = z.infer<typeof dshAccess>
export type PhoneWorkspace = z.infer<typeof workspace>
export type PhoneDevice = z.infer<typeof phoneDevice>
export type PhoneRequest = z.infer<typeof request>
export type PhoneList = z.infer<typeof phoneList>
export type PhoneDecision = z.infer<typeof phoneDecision>
export type PhoneState = PhoneList | { error: 'offline' | 'unconfigured' }
