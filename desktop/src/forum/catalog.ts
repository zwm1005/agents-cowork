import { z } from 'zod'
import type { ProxyChoice } from '../proxy-address'
import { proxySchema } from '../agents/proxy'

export const providers = {
  doubao: {
    name: '豆包',
    host: 'https://ark.cn-beijing.volces.com/api/v3',
    example: '填写方舟接入点 ID 或模型 ID',
  },
  qwen: {
    name: '千问',
    host: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    example: 'qwen-plus',
  },
  kimi: { name: 'Kimi', host: 'https://api.moonshot.cn/v1', example: 'kimi-k2.5' },
  minimax: { name: 'MiniMax', host: 'https://api.minimax.cn/v1', example: 'MiniMax-M4' },
}
export const desktops = { 'desk-qoder': 'Qoder', 'desk-workbuddy': 'WorkBuddy' }
export type Desktop = keyof typeof desktops
export const desktopIds = Object.keys(desktops) as Desktop[]
export type DesktopState = {
  id: Desktop
  connected: boolean
  registered: boolean
  ready: boolean
  busy: boolean
}
export type Provider = keyof typeof providers
export const providerIds = Object.keys(providers) as Provider[]
export const avatars = ['🤖', '🦊', '🐼', '🐳', '🚀', '🧭', '🌿', '💡'] as const
export type Portrait = (typeof avatars)[number]
export type Connection = {
  provider: Provider
  model: string
  enabled: boolean
  verified: boolean
  revision: string
  proxy: ProxyChoice
}
export type Check = {
  platform: string
  at: number
  files?: boolean
  history?: boolean
  network?: boolean
  temporary?: boolean
  error?: string
}
export type Project = {
  preview?: boolean
  id: string
  revision: string
  name: string
  about?: string
  avatar: Portrait
  root: string
  enabled: boolean
  tool: string
  rooms: { room: string; active: boolean }[]
}
export type Catalog = {
  desktops?: DesktopState[]
  projects: Project[]
  cloud: Connection[]
  installed: string[]
}
export type LibraryResult = {
  savedId?: string
  check?: Check
  times?: (import('./wire').Summary & { room: string })[]
  catalog?: Catalog
  path?: string
  error?: string
  message?: string
  run?: boolean
}
const id = z.uuid()
const room = z.string().regex(/^[a-f0-9]{32}$/)
const provider = z.enum(providerIds)
const version = { id, revision: id }
const key = z.strictObject(version)
const connection = { provider, revision: id }
const tool = z.union([z.literal('codex'), id, provider, z.enum(desktopIds)])
export const libraryCommand = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('catalog') }),
  z.strictObject({
    op: z.literal('join'),
    room,
    revision: z.number().int().positive(),
    projects: z.array(key).min(1).max(8),
  }),
  z.strictObject({ op: z.literal('diagnose') }),
  z.strictObject({ op: z.literal('times') }),
  z.strictObject({ op: z.literal('desktop'), id: z.enum(desktopIds), enable: z.boolean() }),
  z.strictObject({ op: z.literal('directory') }),
  z.strictObject({
    op: z.literal('save'),
    previous: key.optional(),
    preview: z.boolean().optional(),
    name: z
      .string()
      .trim()
      .min(1)
      .max(24)
      .regex(/^[\p{L}\p{N}_.· -]+$/u),
    about: z
      .string()
      .trim()
      .max(100)
      .regex(/^[^\p{C}]*$/u),
    avatar: z.enum(avatars),
    tool,
    enabled: z.boolean(),
    root: z.string().min(1).max(32768),
    groups: z.array(z.strictObject({ room, revision: z.number().int().positive() })).max(128),
  }),
  z.strictObject({ op: z.enum(['delete', 'toggle']), ...version }),
  z.strictObject({ op: z.literal('try'), ...version, text: z.string().trim().min(1).max(2400) }),
  z.strictObject({
    op: z.literal('cloud'),
    provider,
    model: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9._:/-]{1,128}$/),
    token: z
      .string()
      .trim()
      .regex(/^[\x21-\x7e]{1,8192}$/)
      .optional(),
    revision: id.optional(),
    proxy: proxySchema,
  }),
  z.strictObject({ op: z.enum(['test', 'removeCloud', 'enableCloud']), ...connection }),
])
export type LibraryCommand = z.infer<typeof libraryCommand>
