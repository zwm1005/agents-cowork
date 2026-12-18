import mqtt, { type MqttClient } from 'mqtt'
import { z } from 'zod'
import { cleanID, peerID, taskID, directory, type SavedRoom, type Directory } from './protocol'
import { valid } from './membership'
export { keys, valid, createRoom, admit, welcome, verifyLocal } from './membership'

const utf = (s: string) => new TextEncoder().encode(s)
const encode = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b)))
const decode = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0))
const ec = { name: 'ECDH', namedCurve: 'P-256' }
const api = crypto.subtle
const hash = async (input: string) =>
  Array.from(new Uint8Array(await api.digest('SHA-256', utf(input))), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('')
const beacon = z.strictObject({
  from: peerID,
  epoch: taskID,
  at: z.number().int(),
  directory,
  offer: z.strictObject({ to: peerID, epoch: taskID, nonce: taskID }).optional(),
})
type Offer = NonNullable<z.infer<typeof beacon>['offer']>
export type Rendezvous = { device: string; listen: boolean; secret: string; announce: () => void }

// 公共信令仅用于发现。每条 WebRTC 链路的握手凭据由双方设备密钥和本轮随机数派生。
export class Discovery {
  private client?: MqttClient
  private subscribed = false
  lastOnline = 0
  get connected() {
    return !!this.client?.connected && this.subscribed
  }
  private topic = ''
  private cipher!: CryptoKey
  private identity!: CryptoKey
  private epoch = cleanID()
  private timer = 0
  private retry = 0
  private stopped = false
  private queue = Promise.resolve()
  private seen = new Map<string, { epoch: string; at: number }>()
  private used = new Set<string>()
  private queued = 0
  constructor(
    private room: () => SavedRoom,
    private broker: string,
    private upgrade: (d: Directory) => Promise<void>,
    private busy: (device: string) => boolean,
    private dial: (r: Rendezvous) => void,
    private status: (text: string) => void,
    private changedEpoch: (device: string) => void
  ) {}
  async start() {
    const room = this.room()
    const root = await hash('tandem-discovery-v1|' + room.seed + '|' + room.id)
    this.topic = 'tandem/v1/' + root.slice(0, 40) + '/host'
    this.cipher = await api.importKey(
      'raw',
      await api.digest('SHA-256', utf('tandem-sealed-v1|' + room.seed)),
      { name: 'AES-GCM' },
      false,
      ['encrypt', 'decrypt']
    )
    this.identity = await api.importKey('pkcs8', decode(room.privateKey), ec, false, ['deriveBits'])
    if (this.stopped) {
      return
    }
    const client = (this.client = mqtt.connect(this.broker, {
      protocolVersion: 5,
      clientId: 'tp-' + cleanID().slice(0, 18),
      clean: true,
      keepalive: 20,
      timerVariant: 'native',
      connectTimeout: 10000,
      reconnectPeriod: 4000,
      resubscribe: false,
    }))
    const disconnected = () => {
      if (this.subscribed) {
        this.lastOnline = Date.now()
      }
      this.subscribed = false
      if (!this.stopped) {
        this.status('正在重新连接群信令，已连通的成员可以继续协作')
      }
    }
    client.on('error', disconnected)
    client.on('close', disconnected)
    const subscribe = () => {
      clearTimeout(this.retry)
      if (this.stopped || !client.connected) {
        return
      }
      client.subscribe(this.topic, { qos: 0 }, (err, grants) => {
        if (this.stopped) {
          return
        }
        if (err || !grants?.length || grants[0].qos > 1) {
          this.status('正在重试群信令，请检查网络设置')
          this.retry = window.setTimeout(subscribe, 8000)
          return
        }
        this.subscribed = true
        this.lastOnline = Date.now()
        this.status('')
        this.publish()
      })
    }
    client.on('connect', subscribe)
    client.on('message', (topic, bytes, packet) => {
      if (
        topic !== this.topic ||
        this.stopped ||
        packet.retain ||
        bytes.length > 10000 ||
        this.queued >= 24
      ) {
        return
      }
      this.queued++
      this.queue = this.queue
        .then(() => this.receive(bytes.toString()))
        .catch(() => {})
        .finally(() => {
          this.queued--
        })
    })
    this.timer = window.setInterval(() => this.publish(), 6000)
  }
  publish(offer?: Offer) {
    void this.announce(offer).catch(() => {})
  }
  private async announce(offer?: Offer) {
    const c = this.client
    if (this.stopped || !c?.connected) {
      return
    }
    const r = this.room()
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const payload = utf(
      JSON.stringify({
        from: r.self,
        epoch: this.epoch,
        directory: r.directory,
        at: Date.now(),
        offer,
      })
    )
    const encrypted = await api.encrypt(
      { name: 'AES-GCM', iv, additionalData: utf(this.topic) },
      this.cipher,
      payload
    )
    if (!this.stopped && c.connected) {
      c.publish(this.topic, encode(iv) + encode(encrypted), {
        qos: 0,
        retain: false,
        properties: { messageExpiryInterval: 12 },
      })
    }
  }
  online(device: string) {
    return Date.now() - (this.seen.get(device)?.at ?? 0) < 17000
  }
  away(device: string) {
    this.seen.delete(device)
  }
  private async receive(raw: string) {
    if (this.stopped || raw.length < 40) {
      return
    }
    const clear = await api.decrypt(
      { name: 'AES-GCM', iv: decode(raw.slice(0, 16)), additionalData: utf(this.topic) },
      this.cipher,
      decode(raw.slice(16))
    )
    const b = beacon.parse(JSON.parse(new TextDecoder().decode(clear)))
    let r = this.room()
    if (b.from === r.self || Math.abs(Date.now() - b.at) > 30000 || this.stopped) {
      return
    }
    // 离线期间获准入群的新成员可带来群主签名的新版名单。只接受追加，拒绝回退或替换。
    const d = b.directory
    if (
      d.entries.length > r.directory.entries.length &&
      r.directory.entries.every(
        (m, i) =>
          m.device === d.entries[i].device &&
          m.name === d.entries[i].name &&
          m.key === d.entries[i].key
      ) &&
      !r.ownerKey &&
      (await valid(r, d))
    ) {
      await this.upgrade(d)
      r = this.room()
    }
    const peer = r.directory.entries.find((e) => e.device === b.from)
    if (!peer || this.stopped) {
      return
    }
    const listen = r.self < b.from
    if (
      b.offer &&
      (listen ||
        b.offer.to !== r.self ||
        b.offer.epoch !== this.epoch ||
        this.used.has(b.offer.nonce))
    ) {
      return
    }
    const previous = this.seen.get(b.from)
    this.seen.set(b.from, { epoch: b.epoch, at: Date.now() })
    if (previous && previous.epoch !== b.epoch) {
      this.changedEpoch(b.from)
    }
    if (this.busy(b.from)) {
      return
    }
    if (!listen && !b.offer) {
      if (previous?.epoch !== b.epoch) {
        this.publish()
      }
      return
    }
    const offer = b.offer ?? { to: b.from, epoch: b.epoch, nonce: cleanID() }
    const pub = await api.importKey('raw', decode(peer.key), ec, false, [])
    const bytes = await api.deriveBits({ name: 'ECDH', public: pub }, this.identity, 256)
    const context = JSON.stringify([
      'tandem-link-v1',
      r.id,
      listen ? r.self : b.from,
      listen ? this.epoch : b.epoch,
      offer.to,
      offer.epoch,
      offer.nonce,
    ])
    const material = await api.importKey('raw', bytes, 'HKDF', false, ['deriveBits'])
    const result = await api.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: utf(r.seed), info: utf(context) },
      material,
      128
    )
    const secret = Array.from(new Uint8Array(result), (v) => v.toString(16).padStart(2, '0')).join(
      ''
    )
    if (!this.stopped && !this.busy(b.from)) {
      if (!listen) {
        this.used.add(offer.nonce)
        if (this.used.size > 128) {
          this.used.delete(this.used.values().next().value!)
        }
      }
      this.dial({ device: b.from, secret, listen, announce: () => this.publish(offer) })
    }
  }
  stop() {
    this.stopped = true
    clearInterval(this.timer)
    clearTimeout(this.retry)
    this.client?.end(true)
  }
}
