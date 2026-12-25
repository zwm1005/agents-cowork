import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import type { Launch } from './stdio'

const models = [
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
] as const
const model = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_./:@+\[\]-]{0,255}$/)
const secret = z
  .string()
  .regex(/^[\x21-\x7e]{1,4096}$/)
  .refine((value) => !/[{}$]/.test(value))
const settings = z.object({
  env: z.record(z.string(), z.unknown()).optional(),
  model: z.unknown().optional(),
})
const digest = (values: unknown[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex')

function invalid(): never {
  throw Error('请检查 Claude Code 的本机网关配置')
}

function userSettings(home: string) {
  const folder = join(home, '.claude')
  const dir = lstatSync(folder, { throwIfNoEntry: false })
  if (!dir) {
    return
  }
  if (!dir.isDirectory()) {
    invalid()
  }
  const file = join(folder, 'settings.json')
  const original = lstatSync(file, { throwIfNoEntry: false, bigint: true })
  if (!original) {
    return
  }
  if (!original.isFile() || original.nlink !== 1n) {
    invalid()
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd, { bigint: true })
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      stat.size > 1024n * 1024n ||
      stat.ino !== original.ino ||
      stat.dev !== original.dev
    ) {
      invalid()
    }
    const value = settings.parse(JSON.parse(readFileSync(fd, 'utf8')))
    return { ...value, stamp: [stat.dev, stat.ino, stat.ctimeNs, stat.size].join(':') }
  } finally {
    closeSync(fd)
  }
}

function address(value: unknown) {
  if (
    typeof value !== 'string' ||
    value.length > 2048 ||
    !/^https?:\/\/[a-z0-9.:[\]-]+(?:\/[\w./~-]*)?$/i.test(value)
  ) {
    invalid()
  }
  const url = new URL(value)
  if (url.protocol !== 'https:' && !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) {
    invalid()
  }
  return url.href.replace(/\/+$/, '')
}

// 同一来源提供完整路由。绝不把用户文件中的凭据拼到启动环境指定的另一个地址。
// 未配置返回 undefined。显式配置不完整时抛错，由上层阻止执行，不能改投官方账号。
export function claudeGateway(home: string) {
  if (!isAbsolute(home)) {
    invalid()
  }
  const shell = process.env.ANTHROPIC_BASE_URL !== undefined
  const file = shell ? undefined : userSettings(home)
  const source = shell ? process.env : file?.env
  if (!source || source.ANTHROPIC_BASE_URL === undefined) {
    if (
      source?.ANTHROPIC_AUTH_TOKEN ||
      source?.ANTHROPIC_API_KEY ||
      process.env.ANTHROPIC_AUTH_TOKEN ||
      process.env.ANTHROPIC_API_KEY
    ) {
      invalid()
    }
    return
  }
  const token = source.ANTHROPIC_AUTH_TOKEN
  const key = source.ANTHROPIC_API_KEY
  if (!!token === !!key) {
    invalid()
  }
  const auth = token ? 'ANTHROPIC_AUTH_TOKEN' : 'ANTHROPIC_API_KEY'
  const env: NodeJS.ProcessEnv = {
    ANTHROPIC_BASE_URL: address(source.ANTHROPIC_BASE_URL),
    [auth]: secret.parse(source[auth]),
  }
  for (const name of models) {
    const value = source[name] ?? (name === 'ANTHROPIC_MODEL' ? file?.model : undefined)
    if (value !== undefined) {
      env[name] = model.parse(value)
    }
  }
  const accountRef = digest(['claude-gateway', home, shell, env])
  const configRef = digest([accountRef, file?.stamp])
  return { env, auth, accountRef, configRef } as const
}

type Gateway = NonNullable<ReturnType<typeof claudeGateway>>

// 隔离 CLI 默认账号与进程环境，避免本机 OAuth 覆盖 API Key。项目续聊只复用该路由的专属目录。
function sessionHome(home: string, account: string) {
  let path = realpathSync(home)
  for (const part of ['.claude', 'cowork-gateway-sessions', account]) {
    path = join(path, part)
    if (!lstatSync(path, { throwIfNoEntry: false })) {
      mkdirSync(path, { mode: 0o700, recursive: true })
    }
    if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) {
      invalid()
    }
  }
  const config = lstatSync(join(path, '.claude'), { throwIfNoEntry: false })
  if (config && !config.isDirectory()) {
    invalid()
  }
  return path
}

export function gatewayLaunch(launch: Launch, gateway: Gateway, persistent: boolean) {
  const home = persistent
    ? sessionHome(launch.env.HOME!, gateway.accountRef)
    : mkdtempSync(join(tmpdir(), 'cowork-claude-'))
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    LANG: 'en_US.UTF-8',
    TMPDIR: tmpdir(),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    ...gateway.env,
  }
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
    if (launch.env[key] !== undefined) {
      env[key] = launch.env[key]
      env[key.toLowerCase()] = launch.env[key]
    }
  }
  return {
    launch: { ...launch, env },
    close() {
      if (!persistent) {
        rmSync(home, { force: true, recursive: true, maxRetries: 3 })
      }
    },
  }
}
