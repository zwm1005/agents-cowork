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
const fingerprints = z
  .array(id)
  .max(1024)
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
const device = identity.extend({
  boundAt: instant.optional(),
  remote: fingerprints.optional(),
  dsh: dshAccess.optional(),
})
const request = identity.extend({ code: pairingCode, expires: instant, approved: z.boolean() })
export const phoneList = z.object({
  connected: z.boolean().optional(),
  projects: z.number().int().nonnegative(),
  pending: z.array(request).max(20),
  devices: z.array(device).max(8),
  dshWorkspaces: z.array(workspace).max(1024).optional(),
  dshStatus: z.enum(['ready', 'offline', 'unavailable']).optional(),
  workspaces: z
    .array(workspace)
    .refine((rows) => new Set(rows.map((w) => w.fingerprint)).size === rows.length)
    .optional(),
})

export const phoneDecision = z.union([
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
    remote: fingerprints,
  }),
])
export type DshAccess = z.infer<typeof dshAccess>
export type PhoneWorkspace = z.infer<typeof workspace>
export type PhoneDevice = z.infer<typeof device>
export type PhoneRequest = z.infer<typeof request>
export type PhoneList = z.infer<typeof phoneList>
export type PhoneDecision = z.infer<typeof phoneDecision>
export type PhoneState = PhoneList | { error: 'offline' | 'unconfigured' }
