import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import type { Duplex } from 'node:stream'
import { checkServerIdentity } from 'node:tls'
import { proxyAddress, type ProxyChoice } from '../../proxy-address'
import { proxySchema } from '../proxy'
import type { resolveTarget } from './destination'

export const remoteProxySchema = proxySchema.refine(
  (proxy) => !('address' in proxy) || !proxy.address || /^https?:\/\//.test(proxy.address)
)

export function remoteProxy(input?: ProxyChoice) {
  const parsed = remoteProxySchema.safeParse(input === undefined ? { mode: 'off' } : input)
  if (!parsed.success) {
    throw Error('请使用不带认证信息的网页代理地址')
  }
  return parsed.data
}

export type ResolveProxy = (url: string) => Promise<string>

// 同一次操作的公开卡片和受保护请求共用同一条路由，系统只接收已校验的源站。
// 只采纳第一条系统指令。不支持的类型、异常、连接失败均不得尝试后备直连。
export async function selectRoute(
  proxy: ProxyChoice,
  origin: string,
  resolveProxy?: ResolveProxy,
  cancel?: AbortSignal
) {
  cancel?.throwIfAborted()
  if (proxy.mode !== 'auto') {
    return proxy.mode === 'manual' ? proxy.address : undefined
  }
  if (!resolveProxy) {
    throw Error('无法自动检测网络代理')
  }
  const timeout = AbortSignal.timeout(10000)
  const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout
  try {
    const result = await new Promise<string>((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      void resolveProxy(origin + '/')
        .then(resolve, reject)
        .finally(() => signal.removeEventListener('abort', abort))
    })
    const first = result.split(';', 1)[0].trim()
    if (/^DIRECT$/i.test(first)) {
      return undefined
    }
    const match = /^(PROXY|HTTP|HTTPS) +([^\s/]+:\d{1,5})$/i.exec(first)
    const route =
      match &&
      proxyAddress((match[1].toUpperCase() === 'HTTPS' ? 'https://' : 'http://') + match[2])
    if (route) {
      return route
    }
  } catch {
    cancel?.throwIfAborted()
    throw Error('无法自动检测网络代理')
  }
  throw Error('当前系统代理不可用')
}

// 代理只收到已审核的 IP 和端口。由客户端在隧道内与目标域名完成第二层 TLS 握手。
export function connectTunnel(
  address: string,
  target: Awaited<ReturnType<typeof resolveTarget>>,
  signal: AbortSignal
) {
  const url = new URL(address)
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const secure = url.protocol === 'https:'
  const authority =
    (target.family === 6 ? '[' + target.hostname + ']' : target.hostname) + ':' + target.port
  return new Promise<Duplex>((resolve, reject) => {
    const request = secure ? httpsRequest : httpRequest
    const req = request({
      hostname,
      port: Number(url.port || (secure ? 443 : 80)),
      method: 'CONNECT',
      path: authority,
      headers: { Host: authority, Connection: 'keep-alive' },
      agent: false,
      signal,
      ...(secure
        ? {
            servername: isIP(hostname) ? '' : hostname,
            rejectUnauthorized: true,
            checkServerIdentity: (_, cert) => checkServerIdentity(hostname, cert),
          }
        : {}),
    })
    function fail() {
      reject(signal.aborted ? signal.reason : Error('远程服务代理连接失败'))
      req.destroy()
    }
    req.once('error', fail)
    req.once('response', fail)
    req.once('connect', (res, socket, head) => {
      if (signal.aborted || res.statusCode !== 200 || head.length) {
        socket.destroy()
        fail()
        return
      }
      resolve(socket)
    })
    req.end()
  })
}
