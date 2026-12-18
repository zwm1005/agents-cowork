import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { AgentCard } from '@a2a-js/sdk'
import { agentCard } from './card'
import { dispatch } from './codec'
import type { Api } from './contract'
import { failure } from './errors'
import { origin } from './policy'

type Options = {
  port: number
  publicOrigin?: string
  version: string
  authenticate(token: string): Api | undefined
}

const limit = 256 * 1024

export async function listenA2A({ port, publicOrigin, version, authenticate }: Options) {
  const published = origin(publicOrigin ?? '')
  const server = createServer({
    headersTimeout: 5000,
    requestTimeout: 15000,
    connectionsCheckingInterval: 1000,
    maxHeaderSize: 16384,
    keepAliveTimeout: 3000,
  })
  server.maxConnections = 48
  server.maxRequestsPerSocket = 100
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw Error('无法启动 A2A 服务')
  }
  const local = 'http://127.0.0.1:' + address.port
  const hosts = new Set(['127.0.0.1:' + address.port, 'localhost:' + address.port])
  if (published) {
    hosts.add(new URL(published).host)
  }
  const card = agentCard(published ?? local, version)
  const tag = '"' + createHash('sha256').update(JSON.stringify(card)).digest('hex') + '"'
  const sdkCard = AgentCard.fromJSON(card)

  async function handle(req: IncomingMessage, res: ServerResponse) {
    function reply(status: number, value?: unknown) {
      if (res.destroyed || res.writableEnded) {
        return
      }
      if (status >= 400) {
        res.setHeader('Connection', 'close')
      }
      res.writeHead(status)
      res.end(value === undefined ? undefined : JSON.stringify(value))
    }
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', 'no-store')
    const headers = req.headersDistinct
    if (headers.host?.length !== 1 || !hosts.has(headers.host[0].toLowerCase()) || headers.origin) {
      return reply(403)
    }
    if (req.method === 'GET' && req.url === '/.well-known/agent-card.json') {
      res.setHeader('Cache-Control', 'max-age=0, must-revalidate')
      res.setHeader('ETag', tag)
      const tags = req.headers['if-none-match']?.split(',').map((t) => t.trim().replace(/^W\//, ''))
      if (tags?.includes(tag) || tags?.includes('*')) {
        return reply(304)
      }
      return reply(200, card)
    }
    if (req.method !== 'POST' || (req.url !== '/a2a' && req.url !== '/a2a/')) {
      return reply(404)
    }
    const token =
      headers.authorization?.length === 1 &&
      /^Bearer +([a-zA-Z0-9._~+\/-]+=*)$/i.exec(headers.authorization[0])?.[1]
    const api = token && authenticate(token)
    if (!api) {
      res.setHeader('WWW-Authenticate', 'Bearer')
      return reply(401)
    }
    if (
      headers['content-type']?.length !== 1 ||
      !/^application\/json(?:\s*;\s*charset="?utf-8"?)?$/i.test(headers['content-type'][0]) ||
      headers['content-encoding']
    ) {
      return reply(415, failure(null, -32005))
    }
    if (Number(req.headers['content-length']) > limit) {
      return reply(413)
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length
      if (size > limit) {
        return reply(413)
      }
      chunks.push(chunk)
    }
    let input: unknown
    try {
      input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    } catch {
      return reply(200, failure(null, -32700))
    }
    if (!api.valid() || !server.listening) {
      return reply(403)
    }
    // 此信号只移除同步等待，持久化后的执行与 HTTP 连接相互独立。
    const waiter = new AbortController()
    res.once('close', () => waiter.abort())
    const result = await dispatch(
      sdkCard,
      headers['a2a-version']?.join(',') || '0.3',
      input,
      api,
      waiter.signal
    )
    if (!api.valid() || !server.listening) {
      return reply(403)
    }
    reply(200, result)
  }
  server.on('request', (req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(500, { Connection: 'close' })
        res.end()
      }
    })
  })
  return {
    port: address.port,
    card,
    async close() {
      if (server.listening) {
        const closed = once(server, 'close')
        server.close()
        server.closeAllConnections()
        await closed
      }
    },
  }
}
