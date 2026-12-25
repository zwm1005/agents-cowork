import { SignalChannel } from './signal-channel'
import type { CloudBridge } from './cloud-types'
import { z } from 'zod'
import { partsAttribute, ResultReader, sendTask, sendResult } from './result-wire'
import {
  type Network,
  type Session,
  type Frame,
  frame,
  projectID,
  nickname,
  taskID,
  normalize,
  cleanID,
} from './protocol'
function iceConfig(net: Network) {
  const iceServers: RTCIceServer[] = [{ urls: net.stun }]
  if (net.username && net.password) {
    const turn = net.turn
    iceServers.push({
      urls:
        turn.startsWith('turn:') && !turn.includes('?')
          ? [turn + '?transport=udp', turn + '?transport=tcp']
          : turn,
      username: net.username,
      credential: net.password,
    })
  }
  return iceServers
}
type Relay = NonNullable<Awaited<ReturnType<CloudBridge['turn']>>>
type RelayState = { relay: Relay } | { error: string; needsLogin?: boolean }

// 只在官方链路申请短期凭据。绝不把它们合并进可编辑、可持久化的网络配置。
async function officialRelay(): Promise<RelayState> {
  try {
    const relay = await window.desk.cloud.turn()
    if (relay && relay.expiresAt * 1000 > Date.now()) {
      return { relay }
    }
    const status = await window.desk.cloud.status(true)
    if (status.limitBytes !== undefined && (status.usedBytes ?? 0) >= status.limitBytes) {
      return status.kind === 'guest' && status.loginAvailable
        ? { error: '体验中继额度已用完，登录后可继续', needsLogin: true }
        : { error: '中继额度已用完，请查看连接设置' }
    }
    return { error: '官方中继暂不可用，请稍后重试' }
  } catch {
    return { error: '未取得官方中继凭据，请检查网络和登录状态' }
  }
}

function iceRelay({ urls, username, credential }: Relay): RTCIceServer {
  return { urls, username, credential }
}

export type RelayProbe = {
  status: 'available' | 'unconfigured' | 'failed'
  message: string
}
export async function probeRelay(net: Network): Promise<RelayProbe> {
  let servers: RTCIceServer[]
  if (net.official) {
    const result = await officialRelay()
    if ('error' in result) {
      return { status: 'failed', message: result.error }
    }
    servers = [iceRelay(result.relay)]
  } else {
    servers = iceConfig(net).slice(1)
    if (!servers.length) {
      return { status: 'unconfigured', message: '未配置中继' }
    }
  }
  let pc: RTCPeerConnection | undefined
  let timer = 0
  try {
    const probe = (pc = new RTCPeerConnection({
      iceServers: servers,
      iceTransportPolicy: 'relay',
    }))
    probe.createDataChannel('test')
    const found = new Promise<boolean>((done) => {
      timer = window.setTimeout(() => done(false), 8000)
      probe.onicecandidate = ({ candidate }) => {
        if (!candidate || candidate.type === 'relay') {
          done(!!candidate)
        }
      }
    })
    await probe.setLocalDescription(await probe.createOffer())
    return (await found)
      ? { status: 'available', message: '已取得中继地址' }
      : { status: 'failed', message: '未取得中继地址，请检查网络和中继配置' }
  } catch {
    return { status: 'failed', message: '中继探测失败' }
  } finally {
    clearTimeout(timer)
    pc?.close()
  }
}
const liveAttribute = 'a=x-acw-public-state:1'
const portraitAttribute = 'a=x-acw-agent-icons:1'
const forumAttribute = 'a=x-acw-public-qa:1'
const activityAttribute = 'a=x-cowork-activity:1'
const followAttribute = 'a=x-cowork-followup:1'
const profileAttribute = 'a=x-tandem-profile:1'
const str = (s: string) => new TextEncoder().encode(s)
const hex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, '0')).join('')
const digest = async (s: string) =>
  hex(new Uint8Array(await crypto.subtle.digest('SHA-256', str(s))))
const signal = z.strictObject({
  device: z.string().regex(/^[0-9A-F]{8}$/),
  project: projectID,
  kind: z.enum(['request', 'offer', 'answer', 'ice', 'reject', 'mismatch', 'restart']),
  data: z.string().max(24000),
})
type Sig = z.infer<typeof signal>
const message = z.strictObject({
  nonce: z.string().regex(/^[0-9a-f]{32}$/),
  at: z.number().int(),
  key: z.string().max(128).optional(),
  sealed: z.string().max(39000).optional(),
})
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u))
const decode = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))
const curve = { name: 'ECDH', namedCurve: 'P-256' }
// 0.5 的帧解析很严格。通过加入请求和数据通道子协议双向确认接单通知能力。
const receipts = 'tandem.receipts.v1'
export class Link {
  private client?: SignalChannel
  private stun?: string
  private relay?: Promise<RelayState>
  private relayError = ''
  private needsLogin = false
  private restartPending = false
  private restarted = false
  private pc?: RTCPeerConnection
  private dc?: RTCDataChannel
  private closed = false
  private pair!: CryptoKeyPair
  private secret?: CryptoKey
  private address = ''
  private pin = ''
  private nonce = ''
  private check = ''
  private remote = ''
  private sentDescription = false
  private incoming: RTCIceCandidateInit[] = []
  private outgoing: string[] = []
  private replay = new Set<string>()
  private phase: Session['phase'] = 'connecting'
  private until = 0
  private connected = false
  private supportsReceipts = false
  private supportsParts = false
  supportsPortrait = false
  supportsPublicState = false
  supportsForum = false
  supportsProfile = false
  supportsFollow = false
  private supportsActivity = false
  private gotRelay = false
  private timer = 0
  private grace = 0
  private introTimer = 0
  private bytes = 0
  private serial: Promise<void> = Promise.resolve()
  constructor(
    private net: Network,
    private project: string,
    private device: string,
    private host: boolean,
    private state: (s: Session) => void,
    private onMessage: (e: Frame) => void,
    private groupAlias?: string
  ) {
    this.net = net
  }
  private update(phase: Session['phase'], info: string, extra: Partial<Session> = {}) {
    if (this.closed) {
      return
    }
    this.phase = phase
    this.state({ phase, info, ...extra })
  }
  private deadline(ms: number, error: string) {
    clearTimeout(this.timer)
    this.timer = window.setTimeout(() => this.close(error), ms)
  }
  async start(raw: string) {
    const code = this.groupAlias ? taskID.parse(raw) : normalize(raw)
    this.pin = code
    if (this.net.official) {
      this.relay = officialRelay()
    }
    this.update('connecting', this.net.official ? '正在连接官方信令服务…' : '正在连接自建信令服务…')
    this.deadline(16000, '信令连接超时，请检查网络')
    this.address = 'tandem/v1/' + (await digest('room|' + code)).slice(0, 40)
    this.pair = await crypto.subtle.generateKey(curve, false, ['deriveBits'])
    if (this.closed) {
      return
    }
    const topic = this.address + (this.host ? '/host' : '/join')
    this.client = new SignalChannel(
      this.net,
      { kind: 'link', topic },
      {
        unavailable: (reason, needsLogin) => {
          if (!this.connected) {
            this.close(reason, needsLogin)
          }
        },
        message: (data) => {
          if (this.closed || this.connected) {
            return
          }
          this.bytes += data.length
          if (this.bytes > 1024 * 1024) {
            this.close('信令超出限制，请重新邀请')
            return
          }
          this.serial = this.serial
            .then(() => this.receive(topic, data))
            .catch(() => {
              if (!this.connected && !this.closed) {
                this.close('协商失败，请检查两端版本后重试')
              }
            })
        },
        ready: (stun) => {
          this.stun = stun
          this.until = Date.now() + 600000
          if (this.host) {
            this.update('waiting', '等待对方加入', { code, until: this.until })
            this.deadline(600000, '验证码已过期，请重新生成')
          } else {
            this.nonce = cleanID()
            this.update('linking', '正在寻找邀请人…')
            this.deadline(15000, '没有收到回应，请核对验证码是否有效')
            void this.emit().catch(() => this.close('发送加入请求失败'))
          }
        },
      }
    )
    void this.client.start()
  }
  private async emit(kind?: Sig['kind'], data = '') {
    if (this.closed || this.connected) {
      return
    }
    const topic = this.address + (this.host ? '/join' : '/host')
    const pkt: z.infer<typeof message> = { nonce: this.nonce, at: Date.now() }
    if (!kind) {
      pkt.key = b64(new Uint8Array(await crypto.subtle.exportKey('raw', this.pair.publicKey)))
    } else {
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const json = JSON.stringify({ device: this.device, project: this.project, kind, data })
      const cipher = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: str(topic + '|' + pkt.at) },
        this.secret!,
        str(json)
      )
      const body = new Uint8Array(12 + cipher.byteLength)
      body.set(iv)
      body.set(new Uint8Array(cipher), 12)
      pkt.sealed = b64(body)
    }
    if (this.closed || this.connected) {
      return
    }
    try {
      await this.client!.publish(JSON.stringify(pkt))
    } catch (error) {
      // Closing MQTT after the first verified DataChannel message can cancel outstanding ICE acknowledgements.
      if (!this.connected && !this.closed) {
        throw error
      }
    }
  }
  private async exchange(nonce: string, key: string) {
    if (this.secret || (this.host ? this.phase !== 'waiting' : nonce !== this.nonce)) {
      return
    }
    let pub: CryptoKey
    try {
      pub = await crypto.subtle.importKey('raw', decode(key), curve, false, [])
    } catch {
      return
    }
    this.nonce = nonce
    const bits = await crypto.subtle.deriveBits(
      { name: 'ECDH', public: pub },
      this.pair.privateKey,
      256
    )
    const material = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveBits'])
    const raw = await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: str(nonce), info: str(this.address + '|' + this.pin) },
      material,
      288
    )
    this.secret = await crypto.subtle.importKey('raw', raw.slice(0, 32), 'AES-GCM', false, [
      'encrypt',
      'decrypt',
    ])
    this.pin = ''
    this.check = (new DataView(raw).getUint32(32) % 1000000).toString().padStart(6, '0')
    if (this.host) {
      this.deadline(15000, '对方没有完成验证，请重新邀请')
      await this.emit()
    } else {
      this.update('linking', '等待邀请人确认', { verify: this.check })
      this.deadline(90000, '等待确认超时，请重新连接')
      await this.emit('request', this.groupAlias ? receipts + '|' + this.groupAlias : receipts)
    }
  }
  private async receive(topic: string, raw: string) {
    if (this.closed || this.connected) {
      return
    }
    let pkt
    try {
      pkt = message.parse(JSON.parse(raw))
    } catch {
      return
    }
    if (Math.abs(Date.now() - pkt.at) > 90000 || Date.now() > this.until) {
      return
    }
    if (pkt.key) {
      await this.exchange(pkt.nonce, pkt.key)
      return
    }
    if (!pkt.sealed || !this.secret || this.nonce !== pkt.nonce) {
      return
    }
    let parsed: Sig
    try {
      const value = decode(pkt.sealed)
      const iv = value.slice(0, 12)
      if (this.replay.has(hex(iv))) {
        return
      }
      const bytes = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: str(topic + '|' + pkt.at) },
        this.secret,
        value.slice(12)
      )
      parsed = signal.parse(JSON.parse(new TextDecoder().decode(bytes)))
      this.replay.add(hex(iv))
    } catch {
      return
    }
    if (this.closed || this.connected) {
      return
    }
    if (parsed.kind === 'mismatch' || parsed.project !== this.project) {
      if (this.host) {
        await this.emit('mismatch')
      }
      this.close('项目标识不同，请两端选择相同项目后再邀请')
      return
    }
    if (parsed.kind === 'reject') {
      this.close('对方已拒绝本次连接')
      return
    }
    if (this.remote && this.remote !== parsed.device) {
      return
    }
    this.remote = parsed.device
    if (this.host && this.phase === 'waiting' && parsed.kind === 'request') {
      const nick =
        this.groupAlias && parsed.data.startsWith(receipts + '|')
          ? nickname.parse(parsed.data.slice(receipts.length + 1))
          : undefined
      this.supportsReceipts = parsed.data === receipts || !!nick
      this.update('review', '收到连接申请', { device: this.remote, verify: this.check, nick })
      this.deadline(Math.min(90000, this.until - Date.now()), '连接申请已过期')
      return
    }
    if (parsed.kind === 'ice' && this.pc) {
      const ice = JSON.parse(parsed.data)
      if (this.pc.remoteDescription) {
        await this.pc.addIceCandidate(ice)
      } else if (this.incoming.length < 128) {
        this.incoming.push(ice)
      }
      return
    }
    if (parsed.kind === 'restart' && this.host && this.pc && this.net.official) {
      this.restartPending = true
      await this.restartIce()
      return
    }
    if (!this.host && parsed.kind === 'offer') {
      if (this.pc) {
        if (!this.net.official || this.restarted || this.pc.signalingState !== 'stable') {
          return
        }
        this.restarted = true
        this.sentDescription = false
      }
      const pc = this.pc ?? (await this.setup())
      if (!pc || this.closed) {
        return
      }
      await pc.setRemoteDescription({ type: 'offer', sdp: this.remoteSdp(parsed.data) })
      await this.drain()
      await pc.setLocalDescription(await pc.createAnswer())
      await this.announce('answer')
    } else if (
      this.host &&
      parsed.kind === 'answer' &&
      this.pc?.signalingState === 'have-local-offer'
    ) {
      await this.pc.setRemoteDescription({ type: 'answer', sdp: this.remoteSdp(parsed.data) })
      await this.drain()
      await this.restartIce()
    }
  }
  async approve(accept: boolean) {
    if (this.closed || this.phase !== 'review' || !this.host || Date.now() > this.until) {
      return
    }
    if (!accept) {
      await this.emit('reject')
      this.close('已拒绝连接')
      return
    }
    const pc = await this.setup()
    if (!pc || this.closed) {
      return
    }
    this.attach(
      pc.createDataChannel('tandem.v1', {
        ordered: true,
        protocol: this.supportsReceipts ? receipts : '',
      })
    )
    await pc.setLocalDescription(await pc.createOffer())
    await this.announce('offer')
  }
  private remoteSdp(sdp: string) {
    const extension = partsAttribute + '\r\n'
    this.supportsParts = sdp.endsWith(extension)
    const base = this.supportsParts ? sdp.slice(0, -extension.length) : sdp
    const profile = profileAttribute + '\r\n'
    this.supportsProfile = base.endsWith(profile)
    const stripped = this.supportsProfile ? base.slice(0, -profile.length) : base
    const follow = followAttribute + '\r\n'
    this.supportsFollow = stripped.endsWith(follow)
    const rest = this.supportsFollow ? stripped.slice(0, -follow.length) : stripped
    const activity = activityAttribute + '\r\n'
    this.supportsActivity = rest.endsWith(activity)
    const tail = this.supportsActivity ? rest.slice(0, -activity.length) : rest
    const forum = forumAttribute + '\r\n'
    this.supportsForum = tail.endsWith(forum)
    const raw = this.supportsForum ? tail.slice(0, -forum.length) : tail
    const portrait = portraitAttribute + '\r\n'
    this.supportsPortrait = raw.endsWith(portrait)
    const remain = this.supportsPortrait ? raw.slice(0, -portrait.length) : raw
    const live = liveAttribute + '\r\n'
    this.supportsPublicState = remain.endsWith(live)
    return this.supportsPublicState ? remain.slice(0, -live.length) : remain
  }
  private async announce(kind: 'offer' | 'answer') {
    const sdp = this.pc!.localDescription!.sdp.trimEnd() + '\r\n'
    await this.emit(
      kind,
      sdp +
        liveAttribute +
        '\r\n' +
        portraitAttribute +
        '\r\n' +
        forumAttribute +
        '\r\n' +
        activityAttribute +
        '\r\n' +
        followAttribute +
        '\r\n' +
        profileAttribute +
        '\r\n' +
        partsAttribute +
        '\r\n'
    )
    this.sentDescription = true
    for (const value of this.outgoing.splice(0)) {
      await this.emit('ice', value)
    }
  }
  private async drain() {
    for (const c of this.incoming.splice(0)) {
      await this.pc!.addIceCandidate(c)
    }
  }
  private async restartIce() {
    const pc = this.pc
    if (
      !this.restartPending ||
      !pc ||
      !this.host ||
      this.restarted ||
      this.closed ||
      this.connected ||
      pc.connectionState === 'connected' ||
      pc.signalingState !== 'stable' ||
      !pc.remoteDescription
    ) {
      return
    }
    this.restarted = true
    this.sentDescription = false
    await pc.setLocalDescription(await pc.createOffer({ iceRestart: true }))
    await this.announce('offer')
  }
  private async prepareIce(): Promise<RTCIceServer[] | undefined> {
    if (!this.net.official) {
      return iceConfig(this.net)
    }
    const servers: RTCIceServer[] = this.stun ? [{ urls: this.stun }] : []
    const pending = this.relay!.then((state) =>
      'relay' in state && state.relay.expiresAt * 1000 <= Date.now() ? officialRelay() : state
    )
    this.relay = undefined
    let timer = 0
    const state = await Promise.race([
      pending,
      new Promise<undefined>((done) => {
        timer = window.setTimeout(done, this.net.relayOnly ? 8000 : 1200)
      }),
    ])
    clearTimeout(timer)
    if (state && 'relay' in state) {
      return [...servers, iceRelay(state.relay)]
    }
    this.relayError = state?.error ?? '正在等待官方中继凭据'
    this.needsLogin = !!state?.needsLogin
    if (this.net.relayOnly) {
      this.close(state?.error ?? '等待官方中继超时，仅中继模式下不会尝试直连', this.needsLogin)
      return
    }
    if (!state) {
      // 先尝试直连。若凭据稍后到达，只在尚未连接时由发起端额外协商一次。
      void pending.then((late) => {
        this.serial = this.serial
          .then(async () => {
            if ('error' in late) {
              this.relayError = late.error
              this.needsLogin = !!late.needsLogin
              return
            }
            const pc = this.pc
            if (
              !pc ||
              this.closed ||
              this.connected ||
              pc.connectionState === 'connected' ||
              this.restarted
            ) {
              return
            }
            pc.setConfiguration({
              ...pc.getConfiguration(),
              iceServers: [...servers, iceRelay(late.relay)],
            })
            this.relayError = ''
            if (this.host) {
              this.restartPending = true
              await this.restartIce()
            } else {
              await this.emit('restart')
            }
          })
          .catch(() => {
            this.relayError = '官方中继协商失败'
          })
      })
    }
    return servers
  }
  private async setup() {
    this.update('linking', '正在建立 WebRTC 数据通道…', { webrtc: true })
    clearTimeout(this.timer)
    this.timer = window.setTimeout(() => this.networkFailure(), 35000)
    const iceServers = await this.prepareIce()
    if (!iceServers || this.closed) {
      return
    }
    const pc = (this.pc = new RTCPeerConnection({
      iceServers,
      iceTransportPolicy: this.net.relayOnly ? 'relay' : 'all',
    }))
    pc.onicecandidate = ({ candidate }) => {
      if (!candidate || this.connected || this.closed) {
        return
      }
      if (candidate.type === 'relay') {
        this.gotRelay = true
      }
      const value = JSON.stringify(candidate.toJSON())
      if (this.sentDescription) {
        void this.emit('ice', value).catch(() => {
          if (!this.connected) {
            this.close('网络候选发送失败')
          }
        })
      } else {
        this.outgoing.push(value)
      }
    }
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') {
        this.networkFailure()
      }
      if (pc.connectionState === 'disconnected') {
        clearTimeout(this.grace)
        this.grace = window.setTimeout(() => this.close('网络中断，请重新邀请'), 10000)
      }
      if (pc.connectionState === 'connected') {
        clearTimeout(this.grace)
      }
    }
    pc.ondatachannel = (e) => {
      if (!this.host && !this.dc && e.channel.label === 'tandem.v1') {
        this.supportsReceipts = e.channel.protocol === receipts
        this.attach(e.channel)
      } else {
        e.channel.close()
      }
    }
    return pc
  }
  private networkFailure() {
    if (this.connected) {
      this.close('WebRTC 通道中断')
    } else if (!this.pc?.remoteDescription) {
      this.close('尚未收到对方的 WebRTC 应答')
    } else if (this.net.official && this.relayError) {
      this.close('直连未成功，' + this.relayError, this.needsLogin)
    } else if (!this.net.official && !this.net.username) {
      this.close('直连未成功，本机未配置 TURN 中继账号')
    } else if (!this.gotRelay) {
      this.close('本机未取得 TURN 中继地址，请检查中继账号和网络')
    } else {
      this.close('本机已取得 TURN 中继地址，双方数据通道仍未连通')
    }
  }
  async routeInfo(): Promise<{ kind: 'direct' | 'relay' | 'unknown'; rttMs?: number }> {
    try {
      const stats = await this.pc!.getStats()
      const reports = Array.from(stats.values())
      const transport = reports.find((r) => r.type === 'transport' && r.selectedCandidatePairId)
      const pair = transport
        ? stats.get(transport.selectedCandidatePairId)
        : reports.find((r) => r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded')
      if (!pair) {
        return { kind: 'unknown' }
      }
      const kinds = [
        stats.get(pair.localCandidateId)?.candidateType,
        stats.get(pair.remoteCandidateId)?.candidateType,
      ]
      return {
        kind: kinds.includes('relay')
          ? 'relay'
          : kinds.every((type) => ['host', 'srflx', 'prflx'].includes(type))
            ? 'direct'
            : 'unknown',
        rttMs: Number.isFinite(pair.currentRoundTripTime)
          ? Math.round(pair.currentRoundTripTime * 1000)
          : undefined,
      }
    } catch {
      return { kind: 'unknown' }
    }
  }
  private attach(dc: RTCDataChannel) {
    const reader = new ResultReader()
    this.dc = dc
    dc.onclose = () => this.close('对方已断开连接')
    dc.onerror = () => this.close('数据通道发生错误')
    // 发起方先发身份，加入方收到后再应答。只重试握手，不重发业务消息。
    let sent = 0
    const introduce = () => {
      if (this.closed || dc.readyState !== 'open' || sent >= 3) {
        return
      }
      try {
        dc.send(JSON.stringify({ type: 'intro', device: this.device, project: this.project }))
        sent++
        if (this.host && !this.connected && sent < 3) {
          this.introTimer = window.setTimeout(introduce, 2000 * sent)
        }
      } catch {
        this.close('无法发送设备身份，请重新连接')
      }
    }
    const onOpen = () => {
      if (this.host && !sent) {
        introduce()
      }
    }
    dc.onopen = onOpen
    dc.onmessage = ({ data }) => {
      if (this.closed) {
        return
      }
      try {
        if (typeof data !== 'string' || data.length > 16000) {
          throw Error()
        }
        const m = reader.read(JSON.parse(data), this.project, this.connected && this.supportsParts)
        if (!m) {
          return
        }
        if (m.type === 'bye') {
          this.close('对方已结束协作')
          return
        }
        if (m.project !== this.project) {
          throw Error()
        }
        if (m.type === 'intro' && m.device === this.remote) {
          if (!this.host || !sent) {
            introduce()
          }
          if (this.connected || this.closed) {
            return
          }
          if (!sent) {
            this.close('数据通道尚未就绪，请重新连接')
            return
          }
          this.connected = true
          clearTimeout(this.introTimer)
          clearTimeout(this.timer)
          this.client?.stop()
          this.secret = undefined
          this.update('ready', '会话已连接', { device: m.device, route: 'WebRTC' })
          void this.routeInfo().then(({ kind }) => {
            const route = { direct: 'WebRTC 直连', relay: 'TURN 中继', unknown: 'WebRTC' }[kind]
            this.update('ready', '会话已连接', { device: m.device, route })
          })
          return
        }
        if (!this.connected || m.type === 'intro') {
          throw Error()
        }
        this.onMessage(m)
      } catch {
        this.close('收到无效的数据，已断开')
      }
    }
    onOpen()
  }
  get healthy() {
    return (
      this.connected &&
      !this.closed &&
      this.dc?.readyState === 'open' &&
      this.pc?.connectionState === 'connected'
    )
  }
  send(data: Frame) {
    if (
      !this.connected ||
      this.closed ||
      !this.dc ||
      this.dc.readyState !== 'open' ||
      this.dc.bufferedAmount > 262144
    ) {
      throw Error('数据通道暂不可用')
    }
    if (data.type === 'activity' && !this.supportsActivity) {
      return
    }
    if (data.type === 'accepted' && !this.supportsReceipts) {
      return
    }
    const message = frame.parse(data)
    if (message.type === 'task') {
      if (message.replyTo && !this.supportsFollow) {
        throw Error('upgrade-follow')
      }
      if (!this.supportsActivity) {
        delete message.publicTask
      }
      return sendTask(message, this.supportsParts, (packet) => this.dc!.send(packet))
    }
    if (message.type === 'result') {
      return sendResult(message, this.supportsParts, (packet) => this.dc!.send(packet))
    }
    this.dc.send(JSON.stringify(message))
  }
  close(reason = '已结束协作', needsLogin = false) {
    if (this.closed) {
      return
    }
    this.closed = true
    clearTimeout(this.introTimer)
    clearTimeout(this.timer)
    clearTimeout(this.grace)
    if (this.dc?.readyState === 'open') {
      try {
        this.dc.send('{"type":"bye"}')
      } catch {}
    }
    this.dc?.close()
    this.pc?.close()
    this.client?.stop()
    this.secret = undefined
    this.pin = ''
    this.state({ phase: 'offline', info: reason, needsLogin })
  }
}
