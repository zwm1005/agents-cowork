import { progressInfo } from './tasks/activity'
import { SignalChannel } from './signal-channel'
import { Link } from './link'
import { inboxPage, type InboxRow } from './reception'
import {
  keys,
  createRoom,
  Discovery,
  verifyLocal,
  admit,
  welcome,
  type Rendezvous,
} from './durable'
import { groupAccess, type SavedRoom, type GroupMode, type GroupKind } from './protocol'
import { setGroupMode, directoryAdvances } from './membership'
import { DispatchSession, sentState, type Query, type Reply, type Outgoing } from './dispatch'
import {
  cleanID,
  makeCode,
  normalize,
  taskID,
  nickname,
  groupTitle,
  roomTitle,
  namesFor,
  type Member,
  type Presence,
  type Item,
  type RoomEvent,
  type Frame,
  type Network,
  type McpState,
} from './protocol'

type Peer = { line: Link; dispatch: DispatchSession; mcp: McpState; last: number; epoch: string }
type Approval = { id: string; name: string; device: string; verify: string }
export type GroupInfo = {
  roomId?: string
  members: Presence[]
  connections: Record<string, string>
  pending: Approval[]
  code?: string
  until?: number
  notice: string
  needsLogin?: boolean
  invitationNotice?: string
  verify?: string
  ready: boolean
  owner: boolean
}
const digest = async (text: string) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))),
    (n) => n.toString(16).padStart(2, '0')
  ).join('')
async function invitationTopic(pin: string, owner: boolean) {
  const room = await digest('group.v2|' + pin)
  return 'tandem/v1/' + room.substring(0, 40) + (owner ? '/host' : '/join')
}

// 官方和自建信令共用 32 位十六进制邀请消息。预检将 UUID 的版本段置零，
// 普通申请仍使用 v4。旧客户端也能按原来的方式回传这次请求的标识。
const checkVersion = '0000'

export function checkInvitation(
  net: Network,
  pin: string,
  onVerified: () => void,
  onError: (reason: string, needsLogin?: boolean) => void
) {
  const parts = crypto.randomUUID().split('-')
  parts[2] = checkVersion
  const request = parts.join('')
  let socket: SignalChannel | undefined
  let done = false
  let timer = window.setTimeout(() => fail('无法连接信令服务，请检查网络'), 15000)

  function dispose() {
    done = true
    window.clearTimeout(timer)
    socket?.stop()
  }
  function fail(reason: string, needsLogin = false) {
    if (!done) {
      dispose()
      onError(reason, needsLogin)
    }
  }
  async function start() {
    const topic = await invitationTopic(normalize(pin), false)
    if (done) {
      return
    }
    const send = new SignalChannel(
      net,
      { kind: 'invite', topic },
      {
        unavailable: fail,
        ready() {
          window.clearTimeout(timer)
          timer = window.setTimeout(
            () => fail('未收到群主回应，请检查群码是否有效、群主是否在线。'),
            8000
          )
          void send.publish(request).catch(() => fail('无法发送验证请求，请重试'))
        },
        message(id) {
          if (!done && id === request) {
            dispose()
            onVerified()
          }
        },
      }
    )
    socket = send
    await send.start()
  }
  void start().catch(() => fail('无法验证群码，请稍后重试'))
  return dispose
}

// 保留旧版默认邀请通道。实际群标识由通过校验的欢迎包提供，绝不用于选择本机路径。
const inviteProject = 'orders-demo'
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

// 群主通过验证码批准入群。每对成员使用独立 WebRTC 通道传递任务，群主不转发任务正文。
export class Group {
  private peers = new Map<string, Peer>()
  // 离线派单只接受显式申请的短期凭据，不复用已断开的会话。
  private deferred = new Map<string, DispatchSession>()
  private members = new Map<string, Member>()
  private requests = new Map<string, { line: Link; approval?: Approval }>()
  private mesh = new Map<string, Link>()
  // 仅供本机显示，不进入群信令、管理同步或旧版 MCP 的成员协议。
  private connections = new Map<string, string>()
  private record?: SavedRoom
  private discovery?: Discovery
  private recovery = 0
  private lastReconnect = 0
  private lastPulse = Date.now()
  private serial = Promise.resolve()
  private signalNotice = ''
  private signalLogin = false
  private loginPeers = new Set<string>()
  private pendingKey?: Awaited<ReturnType<typeof keys>>
  private lobby?: SignalChannel
  private upstream?: Link
  private enrolling = false
  private stopped = false
  private timer = 0
  private expiry = 0
  private code?: string
  private until?: number
  private verify?: string
  private notice = ''
  private invitationNotice = ''
  private mcp: McpState = 'unknown'
  constructor(
    private net: Network,
    private initialProject: string,
    readonly self: string,
    readonly name: string,
    readonly owner: boolean,
    private changed: (state: GroupInfo) => void,
    private ended: (reason: string, needsLogin?: boolean) => void,
    private receive: (m: Frame, peer: string) => void,
    private localState: () => Promise<McpState>,
    private persist: (room: SavedRoom, activate: boolean) => Promise<void>,
    private title?: string
  ) {
    nickname.parse(name)
  }
  get project() {
    return this.record?.project ?? this.initialProject
  }
  private queueChange(fn: () => Promise<void>) {
    const task = this.serial.then(fn)
    this.serial = task.catch(() => {})
    return task
  }
  changeMode(mode: GroupMode) {
    return this.queueChange(async () => {
      if (this.stopped || !this.record || !this.owner) {
        throw Error('请群主在当前群调整权限')
      }
      if (groupAccess(this.record.directory)?.mode === mode) {
        return
      }
      const next = await setGroupMode(this.record, mode)
      await this.persist(next, false)
      this.record = next
      this.discovery?.publish()
      this.refresh()
    })
  }
  private shareProfile(device: string) {
    const room = this.record
    if (room && this.peers.get(device)?.line.supportsProfile) {
      this.control(device, {
        kind: 'profile',
        name: this.label(this.self),
        ...(this.owner && room.title ? { title: room.title } : {}),
      })
    }
  }
  private changeProfile(device: string, name: string, title?: string) {
    return this.queueChange(async () => {
      const current = this.record
      if (!current || this.stopped || !this.members.has(device)) {
        throw Error('请回到原群后重试')
      }
      // 只接受通道本人更新昵称。群名由群主设备更新，群密钥和成员签名保持原样。
      const entries = current.directory.entries
      const nextTitle = device === entries[0].device && title ? title : current.title
      if (name === this.label(device) && nextTitle === current.title) {
        return
      }
      const next: SavedRoom = {
        ...current,
        title: nextTitle,
        aliases: { ...current.aliases, [device]: name },
      }
      if (
        device === this.self &&
        (entries.some(
          (e) => e.device !== device && (same(e.name, name) || same(this.label(e.device), name))
        ) ||
          [...this.requests.values()].some((r) => r.approval && same(r.approval.name, name)))
      ) {
        throw Error('这个昵称已被使用，请换一个')
      }
      await this.persist(next, false)
      if (this.stopped) {
        return
      }
      const before = this.label(this.self)
      this.record = next
      this.rebuild()
      if (before !== this.label(this.self) || device === this.self) {
        for (const peer of this.peers.keys()) {
          this.shareProfile(peer)
        }
      }
      if (device !== this.self && before !== this.label(this.self)) {
        this.notice = '昵称与其他成员冲突，已恢复入群昵称，请重新修改'
        this.refresh()
      }
    })
  }
  rename(name: string, title?: string) {
    return this.changeProfile(
      this.self,
      nickname.parse(name),
      this.owner && title ? groupTitle.parse(title) : undefined
    )
  }
  private rebuild() {
    if (!this.record) {
      return
    }
    this.members.clear()
    const names = namesFor(this.record)
    this.record.directory.entries.forEach(({ device }, i) => {
      this.members.set(device, {
        device,
        name: names.get(device)!,
        owner: i === 0,
        online: device === this.self || this.peers.has(device),
      })
    })
    this.refresh()
  }
  private roster(): Presence[] {
    return [...this.members.values()].map((m) => {
      const me = m.device === this.self
      const p = this.peers.get(m.device)
      return {
        ...m,
        online: me || !!p || !!this.discovery?.online(m.device),
        me,
        reachable: me || !!p,
        mcp: me ? this.mcp : (p?.mcp ?? 'unknown'),
      }
    })
  }
  private refresh() {
    if (this.stopped) {
      return
    }
    const pending = [...this.requests.values()].flatMap((p) => (p.approval ? [p.approval] : []))
    this.changed({
      owner: this.owner,
      ready: this.members.has(this.self),
      members: this.roster(),
      connections: Object.fromEntries(this.connections),
      pending,
      roomId: this.record?.id,
      notice: this.signalNotice || this.notice,
      needsLogin: this.signalLogin || this.loginPeers.size > 0,
      invitationNotice: this.invitationNotice,
      code: this.code,
      until: this.until,
      verify: this.verify,
    })
  }
  label(id: string) {
    return this.members.get(id)?.name ?? id
  }
  forumPeers() {
    return [...this.peers]
      .filter(([device, p]) => p.line.supportsForum && this.members.get(device)?.online)
      .map(([device]) => device)
  }
  publish(device: string, data: import('./forum/wire').ForumPacket) {
    const line = this.peers.get(device)?.line
    if (line?.supportsForum && this.members.get(device)?.online) {
      try {
        if ((data.kind === 'phase' || data.kind === 'stop') && !line.supportsPublicState) {
          return
        }
        if (data.kind === 'directory' && !line.supportsPortrait) {
          data = {
            kind: 'directory',
            agents: data.agents
              .filter((a) => !a.engine || a.engine === 'Codex')
              .map(({ ref, name, about }) => ({ ref, name, about })),
          }
        }
        line.send({ type: 'group', project: this.project, event: { kind: 'forum', data } })
      } catch {
        // 通道拥塞时保持私信可用，未确认的公开消息稍后重传。
      }
    }
  }
  channel(id: string) {
    return this.peers.get(id)?.epoch
  }
  get displayTitle() {
    return this.record ? roomTitle(this.record) : this.title || '群聊'
  }
  async diagnostics() {
    const routes = await Promise.all(
      this.roster()
        .filter((m) => !m.me)
        .map(async (m) => {
          const peer = this.peers.get(m.device)
          if (peer?.line.healthy) {
            const route = await peer.line.routeInfo()
            if (this.peers.get(m.device) === peer && peer.line.healthy) {
              return { name: m.name, ...route }
            }
          }
          const online = this.peers.has(m.device) || !!this.discovery?.online(m.device)
          return {
            name: m.name,
            kind: online ? ('pending' as const) : ('offline' as const),
            reason: online && !peer ? this.connections.get(m.device) : undefined,
          }
        })
    )
    return {
      connected: !!this.discovery?.connected,
      lastOnline: this.discovery?.lastOnline,
      needsLogin: this.signalLogin,
      routes,
    }
  }
  target(raw: string, includeOffline = false) {
    const name = raw.replace(/^@/, '')
    return this.roster().find(
      (m) => !m.me && same(m.name, name) && (includeOffline || (m.online && m.reachable))
    )
  }
  private control(device: string, event: RoomEvent) {
    const line = this.peers.get(device)?.line
    if (!line) {
      return
    }
    try {
      line.send({ type: 'group', project: this.project, event })
    } catch {
      line.close('成员通道已关闭')
    }
  }
  private async pulse() {
    const now = Date.now()
    if (now - this.lastPulse > 25000) {
      this.recover()
    }
    this.lastPulse = now
    this.mcp = await this.localState().catch(() => 'unknown' as const)
    if (this.stopped) {
      return
    }
    for (const [device, p] of this.peers) {
      if (Date.now() - p.last > 22000) {
        p.line.close('成员心跳已超时')
      } else {
        this.control(device, { kind: 'pulse', mcp: this.mcp })
      }
    }
    this.refresh()
  }
  async start(pin?: string, saved?: SavedRoom, kind: GroupKind = 'team') {
    this.timer = window.setInterval(() => void this.pulse(), 5000)
    this.notice = saved ? '正在恢复常驻群…' : '正在准备群身份…'
    this.refresh()
    void this.pulse()
    if (saved) {
      await this.activate(saved)
    } else if (this.owner) {
      const created = await createRoom(this.project, this.self, this.name, kind)
      await this.activate({ ...created, title: this.title })
    } else {
      this.pendingKey = await keys()
      if (!this.stopped) {
        await this.invite(pin)
      }
    }
  }
  private async activate(saved: SavedRoom) {
    await verifyLocal(saved)
    if (this.stopped) {
      return
    }
    if (
      saved.self !== this.self ||
      (this.owner && saved.project !== this.project) ||
      !!saved.ownerKey !== this.owner ||
      saved.directory.entries.find((m) => m.device === this.self)?.name !== this.name
    ) {
      throw Error('群身份不匹配')
    }
    if (this.owner && !groupAccess(saved.directory)) {
      saved = await setGroupMode(saved, 'off')
    }
    await this.persist(saved, true)
    if (this.stopped) {
      return
    }
    this.record = saved
    this.pendingKey = undefined
    this.notice = ''
    this.verify = undefined
    this.rebuild()
    await this.discover()
  }
  get roomId() {
    return this.record?.id
  }
  retryPending(net: Network) {
    if (
      this.stopped ||
      !this.record ||
      net.broker !== this.net.broker ||
      !!net.official !== !!this.net.official
    ) {
      return
    }
    this.net = net
    if (this.roster().some((m) => m.online && !m.reachable)) {
      this.recover(true)
    }
  }
  recover(onlyPending = false) {
    if (!this.record || this.stopped || groupAccess(this.record.directory)?.kind === 'personal') {
      return
    }
    clearTimeout(this.recovery)
    this.recovery = window.setTimeout(
      () => {
        if (this.stopped) {
          return
        }
        this.lastReconnect = Date.now()
        for (const [id, line] of Array.from(this.mesh)) {
          if (onlyPending && this.peers.has(id)) {
            continue
          }
          if (
            !line.healthy ||
            !this.peers.has(id) ||
            Date.now() - this.peers.get(id)!.last > 10000
          ) {
            line.close('正在重连')
          }
        }
        this.discovery?.stop()
        this.signalNotice = onlyPending ? '正在重试未连通的成员…' : '网络变化，正在恢复原群连接…'
        this.refresh()
        void this.discover().catch(() => {
          this.signalNotice = '正在重试群连接，无需重新入群'
          this.refresh()
          this.recover()
        })
      },
      Math.max(700, 3000 - (Date.now() - this.lastReconnect))
    )
  }
  private async discover() {
    if (this.record && groupAccess(this.record.directory)?.kind === 'personal') {
      return
    }
    this.discovery = new Discovery(
      () => this.record!,
      this.net,
      (directory) =>
        this.queueChange(async () => {
          if (this.stopped) {
            return
          }
          if (!directoryAdvances(this.record!.directory, directory)) {
            return
          }
          const upgraded = { ...this.record!, directory }
          await this.persist(upgraded, false)
          this.record = upgraded
          this.rebuild()
        }),
      (device) => this.mesh.has(device),
      (r) => this.connectPeer(r),
      (msg, needsLogin) => {
        this.signalNotice = msg
        this.signalLogin = !!needsLogin
        this.refresh()
      },
      (device) => {
        // 新的发现轮次可以替换尚未完成的握手，不能挤掉仍有心跳的已验证通道。
        if (!this.peers.has(device)) {
          this.mesh.get(device)?.close('正在恢复成员连接')
        }
      }
    )
    await this.discovery.start()
  }
  async invite(pin?: string) {
    if (this.record && groupAccess(this.record.directory)?.kind === 'personal') {
      throw Error('个人群不支持邀请')
    }
    const code = this.owner ? makeCode() : normalize(pin ?? '')
    this.lobby?.stop()
    clearTimeout(this.expiry)
    this.code = undefined
    if (this.owner) {
      this.invitationNotice = '正在生成群码…'
    } else {
      this.notice = '正在连接群主…'
    }
    this.refresh()
    const topic = await invitationTopic(code, this.owner)
    if (this.stopped) {
      return
    }
    const nonce = cleanID()
    const seen = new Set<string>()
    const valid = () => !this.stopped && this.lobby === client
    const stop = (reason: string, needsLogin = false) => {
      if (!valid()) {
        return
      }
      this.lobby = undefined
      client.stop()
      this.code = undefined
      if (!this.owner) {
        this.close(reason, needsLogin)
      } else {
        this.invitationNotice = reason
        this.refresh()
      }
    }
    const publish = (id: string) => {
      if (valid()) {
        void client.publish(id).catch(() => stop('发送邀请失败，请重新邀请'))
      }
    }
    const client = (this.lobby = new SignalChannel(
      this.net,
      { kind: 'invite', topic },
      {
        unavailable: stop,
        ready: () => {
          const ttl = this.owner ? 600000 : 16000
          this.expiry = window.setTimeout(
            () =>
              stop(
                this.owner ? '群码已过期，仅邀请新成员时需要新码' : '没有收到群主回应，请核对群码'
              ),
            ttl
          )
          if (this.owner) {
            this.code = code
            this.until = Date.now() + ttl
            this.invitationNotice = ''
            this.refresh()
          } else {
            publish(nonce)
          }
        },
        message: async (id) => {
          if (
            !taskID.safeParse(id).success ||
            seen.has(id) ||
            seen.size >= 128 ||
            (!this.owner && id !== nonce)
          ) {
            return
          }
          seen.add(id)
          // 填昵称前只确认邀请仍开放。正式申请单独取票，不复用预检结果。
          if (this.owner && id.startsWith(checkVersion, 12)) {
            if (this.code && Date.now() < (this.until ?? 0)) {
              publish(id)
            }
            return
          }
          const secret = (await digest('join.v2|' + code + '|' + id)).slice(0, 32)
          if (!valid()) {
            return
          }
          if (this.owner) {
            if (this.requests.size < 8) {
              this.waitForGuest(id, secret, () => publish(id))
            }
          } else {
            this.lobby = undefined
            client.stop()
            clearTimeout(this.expiry)
            this.joinHost(secret)
          }
        },
      }
    ))
    void client.start()
  }
  private waitForGuest(id: string, secret: string, ready: () => void) {
    let approved: Approval | undefined
    let submitted = false
    const line = new Link(
      this.net,
      inviteProject,
      this.self,
      true,
      (st) => {
        if (this.stopped) {
          return
        }
        if (st.phase === 'waiting') {
          ready()
        } else if (st.phase === 'review' && st.device && st.nick && st.verify) {
          const other = [...this.requests.values()].find(
            (x) =>
              x.approval && (x.approval.device === st.device || same(x.approval.name, st.nick!))
          )
          const conflict =
            this.record?.directory.entries.some((e) => same(e.name, st.nick!)) ||
            [...this.members.values()].some((m) => m.device === st.device || same(m.name, st.nick!))
          if (other || conflict || this.members.size >= 8) {
            this.notice = '拒绝了重名、重复设备或超出 8 人上限的入群请求'
            void line.approve(false)
          } else {
            approved = { id, device: st.device, name: st.nick, verify: st.verify }
            this.requests.set(id, { line, approval: approved })
          }
          this.refresh()
        } else if (st.phase === 'offline') {
          this.requests.delete(id)
          this.refresh()
        }
      },
      (m) => {
        if (
          !approved ||
          submitted ||
          m.type !== 'group' ||
          m.event.kind !== 'enrol' ||
          this.stopped
        ) {
          return
        }
        submitted = true
        const { device, name } = approved
        const key = m.event.key
        this.serial = this.serial
          .then(async () => {
            if (!this.requests.has(id) || this.stopped) {
              return
            }
            if ([...this.members.values()].some((m) => same(m.name, name))) {
              throw Error('群内昵称已被使用')
            }
            const next = await admit(this.record!, { device, name, key })
            if (!this.requests.has(id) || this.stopped) {
              return
            }
            await this.persist(next, false)
            this.record = next
            this.rebuild()
            this.discovery?.publish()
            line.send({
              type: 'group',
              project: inviteProject,
              event: {
                kind: 'welcome',
                room: welcome(next),
                ...(line.supportsProfile ? { title: next.title } : {}),
              },
            })
            this.requests.delete(id)
            this.notice = this.code ? '' : this.notice
            this.refresh()
            window.setTimeout(() => line.close(), 5000)
          })
          .catch(() => {
            this.notice = '无法保存入群申请，请检查本机群记录或成员名额'
            this.refresh()
            line.close()
          })
      },
      this.name
    )
    this.requests.set(id, { line })
    // 群码请求在双方完成握手前仅短暂占用入群位置。
    window.setTimeout(() => {
      const pending = this.requests.get(id)
      if (pending?.line === line && !pending.approval) {
        line.close('群码握手超时')
      }
    }, 20000)
    void line.start(secret).catch(() => line.close())
  }
  approve(id: string, yes: boolean) {
    const r = this.requests.get(id)
    if (r?.approval) {
      void r.line.approve(yes).catch(() => r.line.close())
    }
  }
  private joinHost(secret: string) {
    let host = ''
    const line = (this.upstream = new Link(
      this.net,
      inviteProject,
      this.self,
      false,
      (st) => {
        if (this.stopped) {
          return
        }
        if (st.phase === 'ready' && st.device && !host) {
          host = st.device
          this.notice = '正在登记本机身份…'
          this.refresh()
          line.send({
            type: 'group',
            project: inviteProject,
            event: { kind: 'enrol', key: this.pendingKey!.public },
          })
        } else if (st.phase === 'offline') {
          if (!this.record && !this.enrolling) {
            this.close(st.info, st.needsLogin)
          }
        } else if (st.phase !== 'ready') {
          this.notice = st.info
          this.verify = st.verify
          this.refresh()
        }
      },
      (m) => {
        if (
          this.stopped ||
          this.enrolling ||
          m.type !== 'group' ||
          m.event.kind !== 'welcome' ||
          !this.pendingKey
        ) {
          return
        }
        const r = m.event.room
        if (
          r.directory.entries[0].device !== host ||
          r.directory.entries.find((e) => e.device === this.self)?.key !== this.pendingKey.public
        ) {
          this.close('群成员校验失败')
          return
        }
        this.enrolling = true
        void this.activate({
          ...r,
          title: m.event.title,
          self: this.self,
          privateKey: this.pendingKey.private,
        })
          .then(() => line.close())
          .catch(() => this.close('无法校验或保存本机群身份，请检查系统钥匙串'))
      },
      this.name
    ))
    void line.start(secret).catch(() => this.close('无法加入协作群'))
  }
  private attach(device: string, line: Link) {
    this.members.get(device)!.online = true
    this.peers.set(device, {
      line,
      epoch: cleanID(),
      dispatch: new DispatchSession(this.project, device),
      last: Date.now(),
      mcp: 'unknown',
    })
    this.control(device, { kind: 'pulse', mcp: this.mcp })
    this.shareProfile(device)
    this.refresh()
  }
  private drop(device: string, line: Link) {
    if (this.peers.get(device)?.line !== line) {
      return
    }
    this.peers.delete(device)
    this.discovery?.away(device)
    const member = this.members.get(device)
    if (member) {
      member.online = false
    }
  }
  private route(from: string | undefined, line: Link, m: Frame) {
    if (!from || this.stopped || this.peers.get(from)?.line !== line) {
      return
    }
    if (m.type !== 'group') {
      if (this.members.get(from)?.online && !(m.type === 'task' && m.sample)) {
        this.receive(m, from)
      }
      return
    }
    const e = m.event
    if (e.kind === 'forum' && line.supportsForum && this.members.get(from)?.online) {
      this.receive(m, from)
    } else if (e.kind === 'profile' && line.supportsProfile) {
      void this.changeProfile(from, e.name, e.title).catch(() => {
        this.notice = '群资料更新未保存，请检查本机存储'
        this.refresh()
      })
    } else if (e.kind === 'pulse') {
      const peer = this.peers.get(from)!
      peer.last = Date.now()
      if (peer.mcp !== e.mcp) {
        peer.mcp = e.mcp
        this.refresh()
      }
    }
  }
  private connectPeer({ device, secret, listen, announce }: Rendezvous) {
    let retry = 0
    let timeout = 0
    if (this.mesh.has(device)) {
      return
    }
    const line = new Link(
      this.net,
      this.project,
      this.self,
      listen,
      (st) => {
        if (this.stopped || this.mesh.get(device) !== line) {
          clearInterval(retry)
          clearTimeout(timeout)
          return
        }
        if (st.phase === 'waiting') {
          announce()
          retry = window.setInterval(announce, 2500)
        } else if (st.phase === 'linking' && st.webrtc) {
          // 外层只限制发现和握手。WebRTC 有独立的 35 秒超时，包括中继协商。
          clearTimeout(timeout)
        } else if (st.phase === 'review') {
          clearInterval(retry)
          void line
            .approve(
              st.device === device &&
                st.nick === this.record?.directory.entries.find((e) => e.device === device)?.name
            )
            .catch(() => line.close('WebRTC 协商失败'))
        } else if (st.phase === 'ready') {
          clearInterval(retry)
          clearTimeout(timeout)
          if (st.device !== device || !this.members.has(device)) {
            line.close()
            return
          }
          this.connections.set(device, st.route ?? 'WebRTC')
          this.loginPeers.delete(device)
          if (!this.peers.has(device)) {
            this.attach(device, line)
          } else {
            this.refresh()
          }
        } else if (st.phase === 'offline') {
          clearInterval(retry)
          clearTimeout(timeout)
          this.mesh.delete(device)
          this.connections.set(device, st.info)
          if (st.needsLogin) {
            this.loginPeers.add(device)
          } else {
            this.loginPeers.delete(device)
          }
          this.drop(device, line)
          this.refresh()
          this.discovery?.publish()
        }
      },
      (m) => this.route(device, line, m),
      this.name
    )
    timeout = window.setTimeout(() => line.close('成员握手超时'), 20000)
    this.mesh.set(device, line)
    void line.start(secret).catch(() => line.close('成员信令连接失败'))
  }
  send(device: string, m: Frame) {
    const peer = this.peers.get(device)
    if (!peer || !this.members.get(device)?.online) {
      throw Error('成员未在线')
    }
    return peer.line.send(m)
  }
  close(reason = '已暂离协作群', needsLogin = false) {
    if (this.stopped) {
      return
    }
    this.stopped = true
    this.discovery?.stop()
    clearTimeout(this.expiry)
    clearInterval(this.timer)
    clearTimeout(this.recovery)
    this.lobby?.stop()
    this.upstream?.close()
    for (const { line } of [...this.requests.values(), ...this.peers.values()]) {
      line.close()
    }
    for (const line of this.mesh.values()) {
      line.close()
    }
    this.peers.clear()
    this.ended(reason, needsLogin)
  }
  handle(q: Query, items: Item[], post: (m: Outgoing, peer: string) => void): Reply {
    if (!this.members.has(this.self)) {
      return { error: '尚未加入协作群' }
    }
    if (q.op === 'members' || (q.op === 'status' && !q.target)) {
      return { project: this.project, members: this.roster() }
    }
    if (q.op === 'task') {
      const item = items.find(
        (m) =>
          m.id === q.id && m.project === this.project && m.viaCodex && m.mine && m.type === 'task'
      )
      if (!item?.peer) {
        return { error: '当前群内查不到此 MCP 任务。' }
      }
      return {
        id: item.id,
        device: item.peer,
        project: this.project,
        state: sentState(item),
        ...(q.withProgress && item.progress && !item.result
          ? { progress: progressInfo(item.progress) }
          : {}),
        ...(item.result ? { untrustedReply: item.result } : {}),
      }
    }
    if (q.op === 'inbox') {
      if (q.id && q.after) {
        return { error: '指定来信时不能同时翻页' }
      }
      const start = q.after ? items.findIndex((i) => i.id === q.after) + 1 : 0
      if (q.after && !start) {
        return { error: '翻页编号已过期' }
      }
      const open: (InboxRow & { device: string; name: string; session: string })[] = []
      for (const item of items.slice(start)) {
        const peer = item.peer && this.peers.get(item.peer)
        if (!peer || !item.peer || item.channel !== peer.epoch) {
          continue
        }
        const reception = peer.dispatch.reception
        const row = reception.pending(item, items, q)
        if (row) {
          open.push({
            ...row,
            session: reception.session,
            device: item.peer,
            name: this.label(item.peer),
          })
        }
        if (open.length > 4) {
          break
        }
      }
      return { project: this.project, ...inboxPage(open) }
    }
    if (q.op === 'heartbeat') {
      return { error: '不支持的请求' }
    }
    let device: string | undefined
    if (q.op === 'status' || q.op === 'assign') {
      const member = q.target ? this.target(q.target, q.queueIfOffline) : undefined
      if (!member || (q.op === 'assign' && member.device !== q.device)) {
        return {
          error:
            '请用 cowork_members 核对在线成员，并用相同的 @昵称 获取派单凭据和派单。无法投递时不会群发。',
        }
      }
      device = member.device
      if (
        q.op === 'assign' &&
        q.text.startsWith('@') &&
        !same(q.text.split(/\s/)[0], '@' + member.name)
      ) {
        return { error: '正文开头的 @昵称 与指定收件人不一致，请核对。' }
      }
      if (
        q.op === 'assign' &&
        q.replyTo &&
        !items.some(
          (m) => m.id === q.replyTo && m.peer === device && m.mine && m.type === 'task' && m.result
        )
      ) {
        return { error: '找不到发给该设备的原问题和回复，请核对追问对象。' }
      }
      if (q.queueIfOffline) {
        let queue = this.deferred.get(device)
        if (!queue) {
          queue = new DispatchSession(this.project, device)
          this.deferred.set(device, queue)
        }
        const data = queue.handle(
          { ...q, target: undefined },
          items.filter((m) => m.peer === device),
          (m) => post(m, member.device)
        )
        if ('ticket' in data) {
          return { ...data, connected: member.reachable, queueIfOffline: true }
        }
        if ('state' in data && data.state === 'sent' && !member.reachable) {
          return { ...data, state: 'queued' }
        }
        return data
      }
    } else {
      const item = items.find((i) => i.id === q.id)
      device = item?.peer
      if (!device || this.channel(device) !== item?.channel) {
        return { error: '找不到原任务的在线成员或连接已改变，未发送' }
      }
    }
    const peer = this.peers.get(device)
    if (!peer) {
      return { error: '该同事当前未连接，无法投递' }
    }
    const scoped = items.filter((i) => i.peer === device && i.channel === peer.epoch)
    const request = q.op === 'status' || q.op === 'assign' ? { ...q, target: undefined } : q
    return peer.dispatch.handle(request, scoped, (m) => post(m, device))
  }
}
