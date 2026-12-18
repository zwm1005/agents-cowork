import mqtt, { type MqttClient } from 'mqtt'
import type { SignalRequest } from './cloud-types'
import { cleanID, type Network } from './protocol'

type Listeners = {
  ready: (stun?: string) => void
  message: (data: string) => void
  unavailable: (reason: string, needsLogin?: boolean) => void
}

const channels = {
  invite: { prefix: 'tg-', maxSize: 32, ttl: 15, qos: 1 },
  discover: { prefix: 'tp-', maxSize: 10000, ttl: 12, qos: 0 },
  link: { prefix: 'td-', maxSize: 40000, ttl: 45, qos: 1 },
} as const

// 每张官方票据只适用于一次 MQTT CONNECT 和一对方向固定的主题。
// 成员发现长连接必须重新取票，不让 MQTT.js 自动重用旧口令。
export class SignalChannel {
  private client?: MqttClient
  private subscribed = false
  private stopped = false
  private retry = 0
  private failures = 0

  constructor(
    private net: Network,
    private request: SignalRequest,
    private listeners: Listeners
  ) {}

  get connected() {
    return !!this.client?.connected && this.subscribed
  }

  async start() {
    if (this.stopped) {
      return
    }
    const { kind, topic } = this.request
    const { prefix, maxSize, qos } = channels[kind]
    const official = this.net.official
    try {
      const ticket = official ? await window.desk.cloud.signal(this.request) : undefined
      if (this.stopped) {
        return
      }
      if (official && (!ticket || ticket.expiresAt * 1000 <= Date.now())) {
        this.failed('官方信令凭据无效或已过期')
        return
      }
      const client = (this.client = mqtt.connect(ticket ? ticket.broker : this.net.broker, {
        ...(ticket ? { username: ticket.username, password: ticket.password } : {}),
        protocolVersion: 5,
        keepalive: kind === 'link' ? 15 : 20,
        connectTimeout: kind === 'discover' ? 10000 : 12000,
        reconnectPeriod: 0,
        clean: true,
        clientId: prefix + cleanID().slice(0, 18),
        timerVariant: 'native',
      }))
      const current = () => !this.stopped && client === this.client
      const disconnected = () => {
        if (current()) {
          this.failed(official ? '官方信令连接已断开' : '自建信令连接已断开，请检查网络和 WSS 证书')
        }
      }
      client.on('error', disconnected)
      client.on('close', disconnected)
      client.on('message', (subject, data, packet) => {
        if (current() && subject === topic && !packet.retain && data.length <= maxSize) {
          this.listeners.message(data.toString())
        }
      })
      client.once('connect', () => {
        if (!current()) {
          return
        }
        client.subscribe(topic, { qos }, (error, grants) => {
          if (!current()) {
            return
          }
          if (error || !grants?.length || grants[0].qos > 1) {
            this.failed('信令服务拒绝订阅，请检查连接权限')
            return
          }
          this.subscribed = true
          this.failures = 0
          this.listeners.ready(ticket?.stun)
        })
      })
    } catch {
      if (official && !this.stopped) {
        const status = await window.desk.cloud.status().catch(() => undefined)
        if (status?.kind === 'expired') {
          // 已失效的会话不会通过重试变成访客。用户重新登录后由群组发起恢复。
          this.disconnect()
          if (!this.stopped) {
            this.listeners.unavailable('官方会话已失效，请登录后继续', true)
          }
          return
        }
      }
      this.failed(official ? '无法获取官方信令凭据，请检查网络或登录状态' : '无法连接自建信令服务')
    }
  }

  private failed(reason: string) {
    if (this.stopped) {
      return
    }
    const active = this.subscribed
    this.disconnect()
    this.failures++
    if (this.request.kind === 'discover') {
      this.retry = window.setTimeout(
        () => void this.start(),
        Math.min(30000, 4000 * 2 ** (this.failures - 1))
      )
    } else if (this.net.official && !active && this.failures === 1) {
      // 尚未收到首次 SUBACK 时可以换新票重试，不重复已经开始的邀请和握手。
      this.retry = window.setTimeout(() => void this.start(), 350)
      return
    }
    this.listeners.unavailable(reason)
  }

  async publish(data: string) {
    const { kind, topic } = this.request
    const { qos, ttl } = channels[kind]
    const target =
      kind === 'discover'
        ? topic
        : topic.replace(/\/(host|join)$/, (side) => (side === '/host' ? '/join' : '/host'))
    if (!this.client || !this.connected) {
      throw Error('信令通道未就绪')
    }
    await this.client.publishAsync(target, data, {
      qos,
      retain: false,
      properties: { messageExpiryInterval: ttl },
    })
  }

  private disconnect() {
    const client = this.client
    this.client = undefined
    this.subscribed = false
    client?.end(true)
  }
  stop() {
    this.stopped = true
    clearTimeout(this.retry)
    this.disconnect()
  }
}
