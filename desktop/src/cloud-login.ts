import { randomBytes, createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'

const random = () => randomBytes(32).toString('base64url')

// 授权码由系统浏览器送回随机回环端口，刷新令牌不经过浏览器或渲染进程。
export async function browserLogin(
  endpoint: string,
  clientId: string,
  open: (url: string) => Promise<void>,
  signal: AbortSignal
) {
  const target = new URL(endpoint)
  const state = random()
  const nonce = random()
  const verifier = random()
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10000 })
  const completed = new Promise<string>((resolve, reject) => {
    server.on('request', (req, res) => {
      const addr = server.address()
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
      res.setHeader('Referrer-Policy', 'no-referrer')
      if (
        !addr ||
        typeof addr === 'string' ||
        req.method !== 'GET' ||
        req.headers.host !== '127.0.0.1:' + addr.port ||
        !req.url?.startsWith('/callback?')
      ) {
        res.writeHead(404).end()
        return
      }
      const q = new URLSearchParams(req.url.slice('/callback?'.length))
      if (q.get('state') !== state || q.getAll('state').length !== 1) {
        res.writeHead(400).end('登录请求不匹配，请返回 Agents CoWork。')
        return
      }
      const code = q.get('code')
      if (!code || q.has('error') || q.getAll('code').length !== 1 || code.length > 4096) {
        res.writeHead(400).end('授权未完成，请返回 Agents CoWork。')
        reject(Error('未完成账号授权'))
        return
      }
      res.end('已收到授权，请返回 Agents CoWork 查看登录结果。此窗口可以关闭。')
      resolve(code)
    })
  })
  // 在浏览器完成启动前，回调已经有可能到达。
  void completed.catch(() => {})
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening', { signal })
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      throw Error('无法打开本机登录回调')
    }
    const redirectUri = 'http://127.0.0.1:' + addr.port + '/callback'
    for (const [k, v] of Object.entries({
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: 'openid',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      nonce,
    })) {
      target.searchParams.set(k, v)
    }
    const cancelled = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(Error('登录已取消或超时')), { once: true })
    })
    const code = await Promise.race([open(target.href).then(() => completed), cancelled])
    return { code, nonce, verifier, redirectUri }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
