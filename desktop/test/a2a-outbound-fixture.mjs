import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import dns from 'node:dns/promises'
import https from 'node:https'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'

const key = randomBytes(32)
export const cipher = {
  seal(text) {
    const iv = randomBytes(12)
    const c = createCipheriv('aes-256-gcm', key, iv)
    const data = Buffer.concat([c.update(text, 'utf8'), c.final()])
    return Buffer.concat([iv, c.getAuthTag(), data])
  },
  open(data) {
    const c = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
    c.setAuthTag(data.subarray(12, 28))
    return Buffer.concat([c.update(data.subarray(28)), c.final()]).toString()
  },
}

// 只替换 DNS 和 HTTPS，保留真实的公开卡片解析、凭据校验、SDK 以及请求序列化。
export function mockA2ANetwork(t, card, result) {
  const net = {
    now: 1000,
    locked: false,
    card,
    posts: [],
    gets: [],
    status: 200,
    result,
  }
  t.mock.method(dns, 'lookup', async () => [{ family: 4, address: '93.184.216.34' }])
  t.mock.method(https, 'request', (options) => {
    const req = new EventEmitter()
    const headers = new Headers(options.headers)
    const post = options.method === 'POST'
    req.setHeader = (key, value) => headers.set(key, value)
    req.destroy = () => {
      req.destroyed = true
    }
    req.end = (payload) => {
      const body = post ? JSON.parse(payload) : undefined
      const status = post ? net.status : 200
      if (post) {
        net.posts.push({ options, headers, body })
        net.afterSend?.()
      } else {
        net.gets.push({ options, headers })
      }
      const data = post ? { jsonrpc: '2.0', id: body.id, result: net.result } : net.card
      const res = Readable.from([Buffer.from(JSON.stringify(data))])
      res.statusCode = status
      res.headers = { 'content-type': 'application/json', 'set-cookie': 'ignored' }
      res.complete = true
      req.emit('response', res)
    }
    queueMicrotask(() => {
      const socket = Object.assign(new EventEmitter(), {
        remoteAddress: options.hostname,
        remotePort: 443,
        authorized: true,
      })
      req.emit('socket', socket)
      if (post) {
        net.beforeSend?.()
      }
      socket.emit('secureConnect')
    })
    return req
  })
  return net
}
