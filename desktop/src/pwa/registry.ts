import { services } from '../services'
import { createHash, createHmac, hkdfSync, randomInt } from 'node:crypto'
import WebSocket from 'ws'
import type { Link } from './link'

const endpoint = services.mobile.replace(/^https:/, 'wss:') + 'tunnel'
const chunkSize = 48 * 1024
type Waiter = (ready: boolean) => void

// 每个通道独立记录确认序号。断开时丢弃所有待回包，绝不跨通道重放操作。
class Channel {
  private session?: Buffer
  private sequence = 0
  private ack = 0
  private pending = new Map<number, Waiter>()
  private last = ''
  private timer?: NodeJS.Timeout
  private active = 0
  private closed = false
  constructor(
    readonly socket: WebSocket,
    private link: Link,
    private legacy: string,
    private ready: () => void,
    private lost: () => void
  ) {
    this.watch(10000)
    socket.on('error', () => this.close())
    socket.on('close', () => this.close())
    socket.on('message', (raw, binary) => {
      if (this.closed) {
        return
      }
      try {
        if (binary) {
          throw Error()
        }
        const msg = JSON.parse(raw.toString())
        if (!this.session && msg.op === 'challenge') {
          const publicKey = Buffer.from(msg.key, 'base64')
          if (publicKey.length !== 65 || publicKey[0] !== 4) {
            throw Error()
          }
          const key = this.link.publicKey
          const context = 'cowork/tunnel/v1|' + key + '|' + this.legacy
          this.session = Buffer.from(
            hkdfSync(
              'sha256',
              this.link.ecdh.computeSecret(publicKey),
              Buffer.alloc(32),
              context,
              32
            )
          )
          const proof = createHmac('sha256', this.session).update('host').digest('hex')
          this.send({ op: 'hello', key, legacy: this.legacy, proof })
          void this.sync(true)
        } else if (msg.op === 'ack' && msg.seq === this.ack + 1 && msg.seq <= this.sequence) {
          const route = createHash('sha256')
            .update((this.legacy || 'wss-v1') + '|' + this.link.publicKey)
            .digest('hex')
          if (msg.route !== route) {
            throw Error()
          }
          this.ack = msg.seq
          this.pending.get(msg.seq)?.(true)
          this.pending.delete(msg.seq)
          this.watch(38000)
          if (this.ack === 1) {
            this.ready()
          }
        } else if (msg.op === 'call' && this.session && this.ack > 0) {
          if (this.active >= 8 || !/^[0-9a-f]{32}$/.test(msg.id) || typeof msg.body !== 'string') {
            throw Error()
          }
          void this.call(msg.id, msg.body, msg.tag, this.session)
        } else {
          throw Error()
        }
      } catch {
        this.close()
      }
    })
  }
  private watch(ms: number) {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.close(), ms)
  }
  private send(data: object) {
    if (
      this.socket.readyState !== WebSocket.OPEN ||
      this.socket.bufferedAmount > 10 * 1024 * 1024
    ) {
      this.close()
      return
    }
    this.socket.send(JSON.stringify(data), (err) => {
      if (err) {
        this.close()
      }
    })
  }
  private async call(id: string, body: string, tag: string, session: Buffer) {
    this.active++
    try {
      const result = await this.link.receive(Buffer.from(body), tag, session)
      // 同一连接按序同步设备、邀请码变更后再回包，缩短撤权和单次邀请的生效窗口。
      if (this.closed || !(await this.sync())) {
        return
      }
      const text = JSON.stringify(result)
      if (text.length > 8 * 1024 * 1024) {
        throw Error()
      }
      for (let i = 0; i < text.length && !this.closed; i += chunkSize) {
        const data = text.slice(i, i + chunkSize)
        this.send({ op: i + chunkSize >= text.length ? 'result' : 'part', id, data })
      }
    } catch {
      if (!this.closed) {
        this.send({ op: 'reject', id })
      }
    } finally {
      this.active--
    }
  }
  async sync(force = false) {
    if (this.closed || !this.session || this.pending.size >= 24) {
      return false
    }
    const { devices, invite } = this.link.registration()
    const snapshot = JSON.stringify([devices, invite])
    if (!force && this.last === snapshot && this.sequence === this.ack) {
      return true
    }
    this.last = snapshot
    const seq = ++this.sequence
    return new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => this.close(), 7200)
      this.pending.set(seq, (ok) => {
        clearTimeout(timeout)
        resolve(ok)
      })
      this.send({ op: 'sync', seq, invite, devices })
    })
  }
  close() {
    if (this.closed) {
      return
    }
    this.closed = true
    clearTimeout(this.timer)
    for (const finish of this.pending.values()) {
      finish(false)
    }
    this.pending.clear()
    this.session = undefined
    this.socket.terminate()
    this.lost()
  }
}

export class Registry {
  private channel?: Channel
  private heartbeat?: NodeJS.Timeout
  private retry?: NodeJS.Timeout
  private failures = 0
  private stopped = false
  private online = false
  private waiting = new Set<Waiter>()
  get connected() {
    return this.online
  }
  constructor(
    private link: Link,
    private legacy = '',
    private dial: (() => WebSocket) | undefined = endpoint === 'wss://mobile.invalid/cowork/tunnel'
      ? undefined
      : () => new WebSocket(endpoint, {
        handshakeTimeout: 7000,
        maxPayload: 128 * 1024,
        perMessageDeflate: false,
        followRedirects: false,
        rejectUnauthorized: true,
      })
  ) {}
  start() {
    if (!this.dial || this.stopped || this.channel) {
      return
    }
    clearTimeout(this.retry)
    this.channel = new Channel(
      this.dial(),
      this.link,
      this.legacy,
      () => {
        this.online = true
        this.failures = 0
        this.heartbeat = setInterval(() => void this.channel?.sync(true), 20000)
        this.notify(true)
      },
      () => {
        this.channel = undefined
        this.online = false
        clearInterval(this.heartbeat)
        this.notify(false)
        if (!this.stopped) {
          const delay = Math.min(30000, 1000 * 2 ** Math.min(this.failures++, 5))
          this.retry = setTimeout(() => this.start(), delay + randomInt(750))
        }
      }
    )
  }
  private notify(ok: boolean) {
    for (const finish of this.waiting) {
      finish(ok)
    }
    this.waiting.clear()
  }
  async sync(force = false) {
    if (!this.dial || this.stopped) {
      return false
    }
    if (this.online && this.channel) {
      return this.channel.sync(force)
    }
    if (!force || this.waiting.size >= 8) {
      return false
    }
    this.start()
    // 邀请可能在握手首包发出之后创建，需要再确认当前快照。
    const connected = await new Promise<boolean>((resolve) => {
      const finish = (ok: boolean) => {
        clearTimeout(timeout)
        this.waiting.delete(finish)
        resolve(ok)
      }
      const timeout = setTimeout(() => finish(false), 8200)
      this.waiting.add(finish)
    })
    return connected && !!this.channel && this.channel.sync()
  }
  close() {
    this.stopped = true
    clearTimeout(this.retry)
    this.channel?.close()
    this.notify(false)
  }
}
