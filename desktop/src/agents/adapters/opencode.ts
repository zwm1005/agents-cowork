import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { DriverResult } from '../service'
import { openCodeFlags, runAcp } from './acp'
import type { Launch, TextRun } from './stdio'

const key = z
  .string()
  .regex(/^[\x21-\x7e]{1,4096}$/)
  .refine((value) => !/[{}]/.test(value))
const api = z.object({ type: z.literal('api'), key })
const options = z.strictObject({
  baseURL: z
    .string()
    .max(2048)
    .regex(/^https?:\/\/[a-z0-9.:[\]-]+(?:\/[\w./~-]*)?$/i),
  apiKey: key.optional(),
})
const config = z.object({
  model: z.string().regex(/^[a-z0-9][\w.-]{0,63}\/[a-z0-9][\w./:-]{0,159}$/i),
  provider: z.record(z.string(), z.unknown()).optional(),
  enabled_providers: z.array(z.string()).optional(),
  disabled_providers: z.array(z.string()).optional(),
})

// 只读小型普通 JSON，拒绝链接、配置插值、插件提供的凭据和自定义 SDK。
function read(path: string): unknown {
  if (realpathSync.native(path) !== path) {
    throw Error('配置路径包含链接')
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) {
      throw Error('配置文件不可用')
    }
    return JSON.parse(readFileSync(fd, 'utf8'))
  } finally {
    closeSync(fd)
  }
}

function profile(home: string) {
  try {
    const dir = join(home, '.config', 'opencode')
    // 系统托管配置优先级高于应用注入的限制，不能覆盖或绕开它。
    const managed =
      process.platform === 'darwin' ? '/Library/Application Support/opencode' : '/etc/opencode'
    if (
      [managed, join(dir, 'config.json'), join(dir, 'opencode.jsonc')].some((path) =>
        lstatSync(path, { throwIfNoEntry: false })
      )
    ) {
      return
    }
    const settings = config.parse(read(join(dir, 'opencode.json')))
    const [name, ...parts] = settings.model.split('/')
    const model = parts.join('/')
    if (
      (settings.enabled_providers && !settings.enabled_providers.includes(name)) ||
      settings.disabled_providers?.includes(name) ||
      Object.hasOwn(Object.prototype, name)
    ) {
      return
    }
    const provider = settings.provider?.[name]
    let endpoint: string | undefined
    let credential: string | undefined
    if (name === 'openai' || name === 'anthropic') {
      // 内置供应商的凭据不转发到自定义地址。
      if (provider !== undefined) {
        return
      }
    } else {
      const item = z
        .object({ npm: z.literal('@ai-sdk/openai-compatible'), options })
        .parse(provider)
      const url = new URL(item.options.baseURL)
      const local = ['127.0.0.1', '[::1]'].includes(url.hostname)
      if (!local && (url.protocol !== 'https:' || !item.options.apiKey)) {
        return
      }
      endpoint = url.href
      credential = item.options.apiKey
    }
    if (!credential) {
      const auth = read(join(home, '.local', 'share', 'opencode', 'auth.json'))
      credential = api.parse(z.record(z.string(), z.unknown()).parse(auth)[name]).key
    }
    const account = createHash('sha256')
      .update(JSON.stringify([settings.model, endpoint, credential]))
      .digest('hex')
    return { name, account, model, endpoint, credential }
  } catch {
    return
  }
}

export function openCodeAccount(home: string) {
  return profile(home)?.account
}

export function openCodeOrigin(home: string) {
  const config = profile(home)
  if (config) {
    return config.endpoint
      ? new URL(config.endpoint).origin
      : config.name === 'anthropic'
        ? 'https://api.anthropic.com'
        : 'https://api.openai.com'
  }
}

// 调用方验证原生程序摘要，并为本轮创建和回收独立的空目录。只传递已绑定的一个模型与 API 凭据。
export async function runOpenCodeText(
  launch: Launch,
  run: TextRun,
  home: string,
  account: string
): Promise<DriverResult> {
  const selected = profile(home)
  if (
    !selected ||
    selected.account !== account ||
    run.session ||
    run.input.req.sessionRef ||
    run.input.req.imageRef ||
    run.fileApproval ||
    launch.args.length !== 1 ||
    launch.args[0] !== 'acp' ||
    run.handshake.protocol !== 'ACP 1' ||
    run.handshake.version !== '1.19.6'
  ) {
    return { state: 'rejected' }
  }
  const { model, name, endpoint, credential } = selected
  const provider = endpoint ? 'cowork' : name
  const modelId = provider + '/' + model
  const dir = join(launch.cwd, 'home')
  const cwd = join(launch.cwd, 'workspace')
  mkdirSync(dir, { mode: 0o700 })
  mkdirSync(cwd, { mode: 0o700 })
  const env: NodeJS.ProcessEnv = {
    HOME: dir,
    TMPDIR: dir,
    PATH: '/usr/bin:/bin',
    LANG: 'en_US.UTF-8',
    XDG_CONFIG_HOME: join(dir, '.config'),
    XDG_DATA_HOME: join(dir, '.local/share'),
    XDG_CACHE_HOME: join(dir, '.cache'),
    XDG_STATE_HOME: join(dir, '.local/state'),
    ...openCodeFlags,
    OPENCODE_AUTH_CONTENT: JSON.stringify({ [provider]: { type: 'api', key: credential } }),
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      model: modelId,
      small_model: modelId,
      enabled_providers: [provider],
      permission: { '*': 'deny' },
      share: 'disabled',
      autoupdate: false,
      snapshot: false,
      plugin: [],
      mcp: {},
      lsp: false,
      formatter: false,
      agent: { title: { disable: true } },
      provider: endpoint
        ? {
            [provider]: {
              npm: '@ai-sdk/openai-compatible',
              name: provider,
              options: { baseURL: endpoint },
              models: { [model]: { name: model } },
            },
          }
        : undefined,
    }),
  }
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
    if (launch.env[key] !== undefined) {
      env[key] = launch.env[key]
      env[key.toLowerCase()] = launch.env[key]
    }
  }
  // OpenCode 会把以 /init 等开头的 ACP 文本展开为内置指令。
  const { input, handshake, started } = run
  const req = { ...input.req, text: '用户消息\n' + input.req.text }
  return runAcp(
    { ...launch, cwd, env },
    { input: { ...input, req }, handshake, started, fileApproval: false }
  )
}
