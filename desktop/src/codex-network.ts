import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseEnv } from 'node:util'
import { parse } from 'smol-toml'
import { proxyAddress, proxyChoice, type ProxyChoice, type ProxyInfo } from './proxy-address'

export type ProxyResolver = (url: string) => Promise<string>
export type NetworkProvider = () => Promise<NodeJS.ProcessEnv>
const keys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'] as const
const local = 'localhost,127.0.0.1,::1'
const defaultTarget = 'https://chatgpt.com/backend-api/codex/responses'

// 只允许这四个变量进入子进程。禁止求值或加载项目目录中的 .env。
function pickProxy(source: NodeJS.ProcessEnv) {
  const values: NodeJS.ProcessEnv = {}
  for (const key of keys) {
    const value = source[key.toLowerCase()] ?? source[key]
    if (value !== undefined) {
      if (typeof value !== 'string' || /[\r\n\0]/.test(value)) {
        throw Error('invalid proxy')
      }
      // .env 里有时只填了本机端口或主机和端口。完整地址保留原有认证信息。
      values[key] =
        key !== 'NO_PROXY' && !value.includes('://') ? (proxyAddress(value) ?? value) : value
    }
  }
  return values
}

export function withoutProxy(env: NodeJS.ProcessEnv) {
  return Object.fromEntries(
    Object.entries(env).filter(([k]) => !/^(http|https|all|no)_proxy$/i.test(k))
  )
}

function userProxy(home: string) {
  try {
    return pickProxy(parseEnv(readFileSync(join(home, '.env'), 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
    return {}
  }
}

function systemAddress(result: string) {
  const route = result.split(';')[0].trim()
  if (route === 'DIRECT') {
    return
  }
  const match = /^(PROXY|HTTPS|SOCKS5?|SOCKS4)\s+(\S+:\d+)$/i.exec(route)
  const scheme =
    match &&
    {
      PROXY: 'http',
      HTTPS: 'https',
      SOCKS: 'socks5h',
      SOCKS5: 'socks5h',
      SOCKS4: 'socks4',
    }[match[1].toUpperCase()]
  const address = scheme && proxyAddress(scheme + '://' + match[2])
  if (!address) {
    throw Error('invalid system proxy')
  }
  return address
}

// 设置页只需要协议、主机和端口。认证信息仅保留在启动 Codex 的环境变量中。
function publicAddress(value: string) {
  try {
    const url = new URL(value.includes('://') ? value : 'http://' + value)
    const port = url.port || (url.protocol === 'https:' ? '443' : '80')
    return proxyAddress(url.protocol + '//' + url.hostname + ':' + port)
  } catch {
    return
  }
}

const hasProxy = (p: NodeJS.ProcessEnv) =>
  keys.some((key) => key !== 'NO_PROXY' && Object.hasOwn(p, key))

async function detect(
  home: string,
  env: NodeJS.ProcessEnv,
  resolveProxy?: ProxyResolver,
  baseUrl?: string
) {
  const file = join(home, 'config.toml')
  const cfg = existsSync(file) ? parse(readFileSync(file, 'utf8')) : {}
  const providers = cfg.model_providers as Record<string, { base_url?: unknown }> | undefined
  const base =
    typeof cfg.model_provider === 'string' ? providers?.[cfg.model_provider]?.base_url : undefined
  const url = new URL(baseUrl ?? (typeof base === 'string' ? base : defaultTarget))
  const key = url.protocol === 'https:' ? 'HTTPS_PROXY' : 'HTTP_PROXY'
  const policy = cfg.shell_environment_policy as { set?: NodeJS.ProcessEnv } | undefined
  const configured = userProxy(home)
  // 每个来源的代理地址作为一组使用，避免混用。显式空值和 NO_PROXY=* 表示直连。
  const user = hasProxy(configured)
    ? configured
    : { ...pickProxy(policy?.set ?? {}), ...configured }
  const proxy = hasProxy(user) ? user : { ...pickProxy(env), ...user }
  proxy.NO_PROXY ??= local
  let source: ProxyInfo['source'] = hasProxy(user) ? 'codex' : 'environment'
  if (proxy.NO_PROXY.trim() !== '*') {
    if (hasProxy(proxy)) {
      // 只配置 HTTP 代理端口的客户端也可通过 CONNECT 访问 HTTPS 模型。
      if (proxy.HTTP_PROXY && proxy.HTTPS_PROXY === undefined && proxy.ALL_PROXY === undefined) {
        proxy.HTTPS_PROXY = proxy.HTTP_PROXY
      }
    } else if (
      resolveProxy &&
      ['http:', 'https:'].includes(url.protocol) &&
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    ) {
      url.username = ''
      url.password = ''
      url.search = ''
      url.hash = ''
      const address = systemAddress(await resolveProxy(url.href))
      if (address) {
        proxy[key] = address
        source = 'system'
      }
    }
  }
  const value = proxy[key] ?? proxy.ALL_PROXY
  const address = value && proxy.NO_PROXY.trim() !== '*' ? publicAddress(value) : undefined
  const enabled = !!address
  const info: ProxyInfo = {
    enabled,
    address: address || '',
    source: enabled ? source : value && proxy.NO_PROXY.trim() !== '*' ? 'unavailable' : 'direct',
  }
  return { proxy, info }
}

export async function codexNetwork(
  home: string,
  env: NodeJS.ProcessEnv,
  resolveProxy?: ProxyResolver,
  baseUrl?: string
) {
  return (await detect(home, env, resolveProxy, baseUrl)).proxy
}

export class CodexProxy {
  readonly file: string
  constructor(
    directory: string,
    private home: string,
    private resolve: ProxyResolver,
    private env = process.env
  ) {
    this.file = join(directory, 'codex-proxy.json')
  }

  private read(): ProxyChoice {
    return existsSync(this.file)
      ? proxyChoice(JSON.parse(readFileSync(this.file, 'utf8')))
      : { mode: 'auto' }
  }

  async inspect(automatic = false): Promise<ProxyInfo> {
    try {
      const choice = automatic ? { mode: 'auto' as const } : this.read()
      if (choice.mode !== 'auto' && choice.address) {
        return { source: 'manual', address: choice.address, enabled: choice.mode === 'manual' }
      }
      const { info } = await detect(this.home, this.env, this.resolve)
      return choice.mode === 'off' ? { ...info, enabled: false } : info
    } catch {
      return { source: 'unavailable', address: '', enabled: false }
    }
  }

  // 不缓存探测结果。常驻的手机服务在每次新任务和续聊时重新读取。
  network: NetworkProvider = async () => {
    const choice = this.read()
    if (choice.mode === 'auto') {
      return codexNetwork(this.home, this.env, this.resolve)
    }
    const address = choice.mode === 'manual' ? choice.address : ''
    const proxy: NodeJS.ProcessEnv = {
      HTTP_PROXY: address,
      HTTPS_PROXY: address,
      ALL_PROXY: address,
      NO_PROXY: address ? local : '*',
    }
    // 防止 CLI 从 CODEX_HOME/.env 再次补入小写代理，覆盖用户的开关。
    for (const key of keys) {
      proxy[key.toLowerCase()] = proxy[key]
    }
    return proxy
  }
}
