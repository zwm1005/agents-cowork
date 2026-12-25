import { z } from 'zod'
import { proxyAddress, type ProxyChoice } from '../proxy-address'

const address = z
  .string()
  .max(512)
  .transform((value, ctx) => {
    const parsed = proxyAddress(value)
    if (!parsed) {
      ctx.addIssue({ code: 'custom', message: '代理地址无效' })
      return z.NEVER
    }
    return parsed
  })

// IPC 和密封登记共用校验。禁止在地址中保存代理凭据、路径或其他配置。
export const proxySchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('auto') }),
  z.strictObject({ mode: z.literal('off'), address: address.optional() }),
  z.strictObject({ mode: z.literal('manual'), address }),
])

function httpAddress(value: string) {
  const normalized = proxyAddress(value)
  if (!normalized || !/^https?:\/\//.test(normalized)) {
    throw Error('请检查代理地址和协议，不要包含账号或密码')
  }
  return normalized
}

export function programProxy(choice: ProxyChoice) {
  if (choice.mode === 'manual') {
    return { mode: choice.mode, address: httpAddress(choice.address) }
  }
  return choice
}

export type AutoProxy = (target?: string) => Promise<NodeJS.ProcessEnv>

// 独立程序不能继承桌面账号的代理凭据，也不能从本机 .env 重新补入另一组小写变量。
export async function programNetwork(choice: ProxyChoice, auto?: AutoProxy, target?: string) {
  let http = ''
  let https = ''
  let all = ''
  let bypass = 'localhost,127.0.0.1,::1'
  if (choice.mode === 'auto') {
    if (!auto) {
      throw Error('无法自动检测网络代理')
    }
    const detected = await auto(target)
    const read = (key: string) => {
      const value = detected[key.toLowerCase()] ?? detected[key]
      if (value !== undefined && (typeof value !== 'string' || /[\r\n\0]/.test(value))) {
        throw Error('自动检测的代理配置无效')
      }
      return value
    }
    const route = (key: string) => {
      const value = read(key)
      return value ? httpAddress(value) : ''
    }
    bypass = read('NO_PROXY') ?? bypass
    if (bypass.trim() !== '*') {
      all = route('ALL_PROXY')
      http = route('HTTP_PROXY')
      https = route('HTTPS_PROXY')
      http ||= all || https
      https ||= all || http
    }
  } else if (choice.mode === 'manual') {
    http = https = all = httpAddress(choice.address)
  }
  if (!http && !https && !all) {
    bypass = '*'
  }
  const env: NodeJS.ProcessEnv = {
    HTTP_PROXY: http,
    HTTPS_PROXY: https,
    ALL_PROXY: all,
    NO_PROXY: bypass,
  }
  for (const [key, value] of Object.entries(env)) {
    env[key.toLowerCase()] = value
  }
  return env
}
