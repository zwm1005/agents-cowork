import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { accessSync, constants, lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { z } from 'zod'
import type { TaskStore } from '../tasks/store'
import type { Scope } from '../tasks/model'

const workspace = z.strictObject({
  root: z.string().min(1).max(8192),
  fingerprint: z.string().min(1),
})
const caller = z.strictObject({
  id: z.uuid(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(48)
    .regex(/^[^\x00-\x1f\x7f]+$/),
  expires: z.number().int().positive(),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
})
export const portNumber = z.number().int().min(1024).max(65535)
const config = z.strictObject({
  service: z.uuid(),
  workspace: workspace.optional(),
  callers: z.array(caller).max(16),
  port: portNumber,
  publicOrigin: z.string().max(512).optional(),
})
export type Policy = z.infer<typeof config>
export type Caller = z.infer<typeof caller>
export type Workspace = z.infer<typeof workspace>
const key = 'a2a-policy-v1'
export class PolicyError extends Error {}

// 规范路径相同也不能把原授权授予新挂载或替换后的目录。
export function identify(path: string): Workspace {
  try {
    const root = realpathSync.native(path)
    const stat = lstatSync(root, { bigint: true })
    if (!isAbsolute(path) || !stat.isDirectory() || dirname(root) === root) {
      throw new PolicyError()
    }
    accessSync(root, constants.R_OK | constants.X_OK)
    return workspace.parse({ root, fingerprint: [stat.dev, stat.ino, stat.birthtimeNs].join('/') })
  } catch {
    throw new PolicyError('请选择有读取权限的独立样例目录，不能使用磁盘根目录。')
  }
}
export function unchanged(saved: Workspace) {
  try {
    const checked = identify(saved.root)
    return saved.root === checked.root && saved.fingerprint === checked.fingerprint
  } catch {
    return false
  }
}
export function origin(input: string) {
  const value = input.trim()
  if (!value) {
    return
  }
  try {
    const url = new URL(value)
    if (
      /^https:\/\/[^/?#@\\\s]+\/?$/i.test(value) &&
      url.hostname &&
      !url.username &&
      !url.password &&
      url.port !== '0'
    ) {
      return url.origin
    }
  } catch {
    // 统一返回不含输入内容的错误。
  }
  throw new PolicyError('请填写 HTTPS 站点地址，不含账号、路径或参数。仅本机使用时留空。')
}

// 首次使用前不写库。启停只对本次应用进程有效，升级与回退后均须显式重新开启。
export function loadPolicy(store: TaskStore): Policy {
  const row = store.db.prepare('SELECT value FROM cw_meta WHERE name=?').get(key)
  if (!row) {
    return { service: randomUUID(), callers: [], port: 27884 }
  }
  return config.parse(store.open('cw_meta', '', key, row.value))
}
export function savePolicy(store: TaskStore, policy: Policy) {
  const data = config.parse(policy)
  store.db
    .prepare(
      'INSERT INTO cw_meta(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value'
    )
    .run(key, store.seal('cw_meta', '', key, data))
  return data
}
export function binding(policy: Policy, c: Caller): Scope {
  const { root, fingerprint } = policy.workspace!
  return {
    source: 'incoming',
    service: policy.service,
    principal: c.id,
    project: 'readonly-analysis',
    binding: JSON.stringify([root, fingerprint]),
  }
}
export function issue(policy: Policy, name: string, days: number) {
  if (policy.callers.length >= 16) {
    throw new PolicyError('已达 16 个调用者，请先撤销不再使用的凭据。')
  }
  if (policy.callers.some((c) => c.name === name)) {
    throw new PolicyError('调用者名称已使用，请换一个名称或先撤销原授权。')
  }
  const token = randomBytes(32).toString('base64url')
  const entry = caller.parse({
    id: randomUUID(),
    name,
    expires: Date.now() + days * 86400000,
    digest: createHash('sha256').update(token).digest('hex'),
  })
  return { token, entry }
}
export function match(policy: Policy, token: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
    return
  }
  const digest = createHash('sha256').update(token).digest()
  return policy.callers.find(
    (c) => timingSafeEqual(digest, Buffer.from(c.digest, 'hex')) && c.expires > Date.now()
  )
}
