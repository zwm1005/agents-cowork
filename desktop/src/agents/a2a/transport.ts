import { Agent, request } from 'node:https'
import { isIP, SocketAddress } from 'node:net'
import { checkServerIdentity, connect, type ConnectionOptions, type TLSSocket } from 'node:tls'
import { resolveTarget } from './destination'
import { connectTunnel } from './proxy'

const maxBytes = 256 * 1024

// 首期仅开放公网 DNS 名和 HTTPS 默认端口。网址只在主进程内解析。
export function checkedHttpsUrl(value: string): URL {
  if (
    value.length > 2048 ||
    !/^https:\/\/[^/]/i.test(value) ||
    /[\s\\?#\x00-\x1f\x7f]/u.test(value) ||
    /[@%]/.test(value.split('/')[2])
  ) {
    throw Error('请使用不带凭据、查询或片段的 HTTPS 地址')
  }
  const url = URL.parse(value)
  if (!url || url.port || url.username || url.password) {
    throw Error('仅支持 HTTPS 默认端口')
  }
  const name = url.hostname
  if (
    name.length > 253 ||
    !name.includes('.') ||
    isIP(name) ||
    name.split('.').some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)) ||
    /(?:^|\.)(localhost|local|internal|lan|localdomain|home\.arpa|onion)$/i.test(name)
  ) {
    throw Error('请使用公开服务的域名')
  }
  return url
}

function matchesPeer(socket: TLSSocket, target: Awaited<ReturnType<typeof resolveTarget>>) {
  if (!socket.authorized || !socket.remoteAddress || socket.remotePort !== target.port) {
    return false
  }
  if (target.family === 4) {
    return socket.remoteAddress === target.hostname
  }
  return (
    isIP(socket.remoteAddress) === 6 &&
    new SocketAddress({ family: 'ipv6', address: socket.remoteAddress }).address ===
      new SocketAddress({ family: 'ipv6', address: target.hostname }).address
  )
}

// 直连和代理均使用本轮 DNS 校验的 IP。TLS SNI、证书校验和 HTTP Host 使用原域名。
// 每次调用重新解析，不复用连接池、登录态或其他 Agent 的授权头。
type Post = {
  model?: boolean
  body: string
  authorize: (send: (token: string) => void) => Promise<void>
}
async function exchange(
  address: string,
  cancel?: AbortSignal,
  proxy?: string,
  post?: Post
): Promise<Response> {
  const url = checkedHttpsUrl(address)
  const timeout = AbortSignal.timeout(post ? 30000 : 10000)
  const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout
  const target = await resolveTarget(url.hostname, signal)
  signal.throwIfAborted()
  const tunnel = proxy ? await connectTunnel(proxy, target, signal) : undefined
  return new Promise<Response>((resolve, reject) => {
    signal.throwIfAborted()
    const tls = {
      servername: url.hostname,
      rejectUnauthorized: true,
      checkServerIdentity: (_, cert) => checkServerIdentity(url.hostname, cert),
    } satisfies ConnectionOptions
    // 隧道的 TCP 对端是代理，不能用其地址比对目标。只允许本次握手的套接字。
    const secure = tunnel && connect({ socket: tunnel, ...tls })
    const agent = secure ? new Agent({ keepAlive: false }) : false
    if (agent && secure) {
      agent.createConnection = () => secure
    }
    const trusted = (socket: TLSSocket) =>
      secure
        ? socket === secure && socket.authorized && !socket.destroyed && !tunnel?.destroyed
        : matchesPeer(socket, target)
    const req = request({
      method: post ? 'POST' : 'GET',
      ...target,
      path: url.pathname,
      ...tls,
      headers: { Host: url.hostname, Accept: 'application/json', 'Accept-Encoding': 'identity' },
      agent,
      signal,
    })
    function fail(reason: string) {
      reject(Error(reason))
      req.destroy()
    }
    req.once('error', () => reject(signal.aborted ? signal.reason : Error('远程服务请求失败')))
    req.once('socket', (socket) => {
      socket.once('secureConnect', () => {
        if (signal.aborted || !trusted(socket as TLSSocket)) {
          fail('远程服务的连接身份不匹配')
          return
        }
        if (!post) {
          req.end()
          return
        }
        // DNS 和 TLS 握手期间可能已经撤权。此刻才复核并从密钥库读取令牌。
        void post
          .authorize((token) => {
            if (signal.aborted || req.destroyed || !trusted(socket as TLSSocket)) {
              fail('远程服务连接已失效')
              return
            }
            if (!post.model) {
              req.setHeader('A2A-Version', '1.0')
            }
            req.setHeader('Content-Type', 'application/json')
            req.setHeader('Content-Length', Buffer.byteLength(post.body))
            req.setHeader('Authorization', 'Bearer ' + token)
            req.end(post.body)
          })
          .catch(() => fail('远程授权已变更或凭据不可用'))
      })
    })
    req.once('upgrade', (_, socket) => {
      socket.destroy()
      fail('不允许切换远程传输协议')
    })
    req.once('response', (res) => {
      res.once('error', () => fail('远程服务响应中断'))
      if (post && (res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 429)) {
        // 调用端只需要状态。丢弃可能回显凭据的错误页面、Cookie 和响应头。
        resolve(new Response('{}', { status: res.statusCode }))
        req.destroy()
        return
      }
      if (res.statusCode !== 200) {
        fail('远程服务未返回成功响应，不跟随重定向')
        return
      }
      const type = res.headers['content-type']?.split(';')[0].trim().toLowerCase()
      if (
        type !== 'application/json' ||
        (res.headers['content-encoding'] ?? 'identity') !== 'identity'
      ) {
        fail('远程服务须返回未压缩的 JSON')
        return
      }
      if (Number(res.headers['content-length']) > maxBytes) {
        fail('远程响应超出大小限制')
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxBytes) {
          fail('远程响应超出大小限制')
          return
        }
        chunks.push(chunk)
      })
      res.once('end', () => {
        if (!res.complete || signal.aborted) {
          reject(signal.aborted ? signal.reason : Error('远程响应不完整'))
          return
        }
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
          resolve(new Response(text, { headers: { 'Content-Type': 'application/json' } }))
        } catch {
          reject(Error('远程响应编码无效'))
        }
      })
    })
  }).finally(() => tunnel?.destroy())
}

export async function readPublicCard(
  address: string,
  cancel?: AbortSignal,
  proxy?: string
): Promise<string> {
  return (await exchange(address, cancel, proxy)).text()
}

// 仅供主进程中已绑定目的地址的服务使用，不把请求头或凭据交给渲染进程。
export async function postBoundJson(
  address: string,
  post: Post,
  signal?: AbortSignal,
  proxy?: string
) {
  if (Buffer.byteLength(post.body) > maxBytes) {
    throw Error('远程请求超出大小限制')
  }
  return exchange(address, signal, proxy, post)
}
