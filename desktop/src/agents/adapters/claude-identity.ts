import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { claudeGateway, gatewayLaunch } from './claude-gateway'
import type { Launch } from './stdio'

const execute = promisify(execFile)
const digest = (...values: unknown[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex')
const account = z.object({
  accountUuid: z.uuid(),
  organizationUuid: z.uuid(),
  emailAddress: z.string().min(1).max(512),
})
const profile = z.object({
  oauthAccount: account,
  mcpServers: z.unknown().optional(),
  permissions: z.unknown().optional(),
  env: z.unknown().optional(),
})

function stamp(path: string) {
  const value = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (value && (!value.isFile() || value.nlink !== 1n)) {
    throw Error('Claude 配置不是普通文件')
  }
  return value && [value.dev, value.ino, value.size, value.ctimeNs].join(':')
}

function readProfile(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) {
      throw Error('无法核对 Claude 账号')
    }
    return profile.parse(JSON.parse(readFileSync(fd, 'utf8')))
  } finally {
    closeSync(fd)
  }
}

// 初次信任前不启动 CLI。仅取账号、组织及影响授权的配置，忽略每次启动都会变化的
// 提示、计数和项目历史。凭据文件只取状态，macOS 的 OAuth 也可能由钥匙串保管。
function inspect(home: string, configDir?: string) {
  if (!isAbsolute(home) || (configDir && configDir !== join(home, '.claude'))) {
    throw Error('Claude 配置目录无效')
  }
  const dir = join(home, '.claude')
  const root = lstatSync(dir, { throwIfNoEntry: false })
  if (root && !root.isDirectory()) {
    throw Error('Claude 配置目录无效')
  }
  const standard = join(home, '.claude.json')
  const file = configDir || !stamp(standard) ? join(dir, '.claude.json') : standard
  const { oauthAccount, ...settings } = readProfile(file)
  const credential = stamp(join(dir, '.credentials.json'))
  const accountRef = digest(home, oauthAccount, credential)
  const configRef = digest(
    file,
    settings,
    ...[
      'settings.json',
      'settings.local.json',
      '.mcp.json',
      'managed-settings.json',
      'remote-settings.json',
    ].map((name) => stamp(join(dir, name)))
  )
  return {
    accountRef,
    configRef,
    identified: !!credential || process.platform === 'darwin',
    oauthAccount,
  }
}

function unknown(home: string) {
  return {
    accountRef: digest(home, 'unknown'),
    configRef: digest(home, 'invalid'),
    identified: false,
  }
}

// 仅返回可参与登记和授权的摘要，原始地址和密钥不进入实例、界面或持久化记录。
export function claudeSnapshot(home: string) {
  try {
    const route = claudeGateway(home)
    if (route) {
      const { accountRef, configRef } = route
      return { route: 'gateway' as const, accountRef, configRef, identified: true }
    }
  } catch {
    return { route: 'invalid' as const, ...unknown(home) }
  }
  try {
    const { accountRef, configRef, identified } = inspect(home)
    return { route: 'oauth' as const, accountRef, configRef, identified }
  } catch {
    return { route: 'oauth' as const, ...unknown(home) }
  }
}

export function claudeIdentity(home: string) {
  const { accountRef, configRef, identified } = claudeSnapshot(home)
  return { accountRef, configRef, identified }
}

async function statusOf(launch: Launch) {
  const { stdout } = await execute(
    launch.executable,
    ['--safe-mode', '--setting-sources', '', 'auth', 'status', '--json'],
    {
      cwd: launch.cwd,
      env: launch.env,
      signal: launch.signal,
      timeout: 5000,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    }
  )
  const status = JSON.parse(stdout)
  if (status.loggedIn !== true || status.apiProvider !== 'firstParty') {
    throw Error('Claude 身份不可用')
  }
  return status
}

// 仅在已确认的执行请求中调用 auth status，发出正文、批准文件写入和交付前再核对同一身份。
export async function verifyClaudeAccount(launch: Launch, expected: string, persistent: boolean) {
  let isolated: ReturnType<typeof gatewayLaunch> | undefined
  try {
    const { HOME, CLAUDE_CONFIG_DIR } = launch.env
    if (!HOME) {
      return false
    }
    const route = claudeGateway(HOME)
    if (route) {
      if (route.accountRef !== expected) {
        return false
      }
      isolated = gatewayLaunch(launch, route, persistent)
      const status = await statusOf(isolated.launch)
      const key = route.auth === 'ANTHROPIC_API_KEY'
      const current = () => {
        const active = claudeSnapshot(HOME)
        return (
          active.route === 'gateway' &&
          active.accountRef === expected &&
          active.configRef === route.configRef
        )
      }
      if (
        !current() ||
        (key
          ? status.authMethod !== 'api_key' || status.apiKeySource !== route.auth
          : status.authMethod !== 'oauth_token' || status.apiKeySource !== undefined)
      ) {
        throw Error('Claude 网关身份不一致')
      }
      const source = z.object({
        apiProvider: z.literal('firstParty'),
        tokenSource: z.literal(key ? 'none' : 'ANTHROPIC_AUTH_TOKEN'),
        apiKeySource: key ? z.literal('ANTHROPIC_API_KEY') : z.undefined().optional(),
      })
      return {
        ...isolated,
        keySource: key ? 'ANTHROPIC_API_KEY' : 'none',
        matches: (value: unknown) => source.safeParse(value).success && current(),
      }
    }
    const before = inspect(HOME, CLAUDE_CONFIG_DIR)
    if (!before.identified || before.accountRef !== expected) {
      return false
    }
    const status = await statusOf(launch)
    const current = () => {
      const active = inspect(HOME, CLAUDE_CONFIG_DIR)
      return (
        !claudeGateway(HOME) &&
        active.accountRef === expected &&
        active.configRef === before.configRef
      )
    }
    if (
      status.authMethod !== 'claude.ai' ||
      status.orgId !== before.oauthAccount.organizationUuid ||
      status.email !== before.oauthAccount.emailAddress ||
      !current()
    ) {
      return false
    }
    return {
      launch,
      keySource: 'none',
      close() {},
      matches(value: unknown) {
        const result = z
          .object({ email: z.string(), apiProvider: z.literal('firstParty') })
          .safeParse(value)
        return result.success && result.data.email === status.email && current()
      },
    }
  } catch {
    isolated?.close()
    return false
  }
}
