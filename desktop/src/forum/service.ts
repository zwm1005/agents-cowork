import { randomUUID, createHash } from 'node:crypto'
import { basename } from 'node:path'
import { safeAutoReply } from '../auto-reply'
import { directoryKey } from '../agents/desktop-store'
import type { McpGrant } from '../agents/mcp-grant'
import {
  forumCommand,
  forumPacket,
  type ForumPacket,
  type ForumResult,
  type AgentCard,
  type Participant,
  type Question,
  type Answer,
  type ForumView,
} from './wire'
import { AnalysisError } from '../auto-errors'
import type { Phase, Clock, Summary } from './wire'
import { providerIds } from './catalog'
import { ForumStore, type Membership } from './store'

export type RoomContext = {
  title?: string
  personal?: boolean
  local?: boolean
  id: string
  self: string
  members: string[]
  revision: number
  read: boolean
  root: string
  mcp?: McpGrant
  available: boolean
  idle?: string[]
  engines?: Record<string, string>
  readerRevision?: number
}
export type ReadJob = {
  preview?: boolean
  materials?: string[]
  local?: boolean
  phase?: (phase: Phase) => void
  room?: string
  tool?: string
  name?: string
  root: string
  instruction: string
  about?: string
  mcp?: McpGrant
  signal: AbortSignal
  validate: () => void
}
type Environment = {
  store: ForumStore
  room: (id: string) => RoomContext
  choose: (room: string, name: string, custom: boolean) => Promise<string | undefined>
  run: (job: ReadJob) => Promise<string>
  notify: (room: string) => void
  send: (room: string, peer: string, data: ForumPacket) => void
}
class Notice extends Error {}
const check = (ok: unknown, message = '群权限或成员已变化，请重新选择。') => {
  if (!ok) {
    throw new Notice(message)
  }
}
function revision(item: Membership, c: RoomContext) {
  return !item.tool || item.tool === 'codex'
    ? c.available
      ? (c.readerRevision ?? 'ok')
      : undefined
    : c.engines?.[item.tool]
}
function badge(item: Membership, c: RoomContext): AgentCard {
  // 工具授权、群策略或本机开关变化时轮换目标，旧消息不能改投新实例。
  const ref = createHash('sha256')
    .update(JSON.stringify([c.id, c.revision, revision(item, c), item.id]))
    .digest('hex')
    .slice(0, 32)
  const engine =
    !item.tool || item.tool === 'codex'
      ? 'Codex'
      : providerIds.some((p) => p === item.tool)
        ? '云端模型'
        : '本机工具'
  return { name: item.name, ref, about: item.about, avatar: item.avatar, engine }
}
function identity(a: { device: string; ref: string }) {
  return a.device + '.' + a.ref
}

export class Forum {
  private contacts = new Map<string, Map<string, AgentCard[]>>()
  private lastSync = new Map<string, { at: number; key: string }>()
  private active = new Map<
    AbortController,
    { room: string; ref: string; question: string; sender: string; self: string }
  >()
  private clocks = new Map<string, Map<string, Clock>>()
  private times = new Map<string, Summary[]>()
  private live(room: string) {
    if (!this.clocks.has(room)) {
      this.clocks.set(room, new Map())
    }
    return this.clocks.get(room)!
  }
  private expireClocks(c: RoomContext, peers?: Set<string>) {
    const clocks = this.live(c.id)
    const before = clocks.size
    for (const [key, clock] of clocks) {
      if (
        clock.by !== c.self &&
        (!c.read ||
          !c.members.includes(clock.by) ||
          (peers && !peers.has(clock.by)) ||
          Date.now() - clock.updated > 35000)
      ) {
        clocks.delete(key)
      }
    }
    return clocks.size !== before
  }
  private stop(c: RoomContext, q: Question, by: string, ref: string) {
    check(q.to.some((t) => t.device === by && t.ref === ref) && c.read)
    if (by !== c.self) {
      check(q.by === c.self && this.peers(c.id).has(by))
      this.deliver(c, by, { kind: 'stop', sender: q.by, question: q.id, ref })
      return
    }
    for (const [control, run] of this.active) {
      if (run.room === c.id && run.question === q.id && run.sender === q.by && run.ref === ref) {
        control.abort('cancelled')
      }
    }
  }
  private closed = false
  private recent = new Map<string, (Question | Answer)[]>()
  constructor(private env: Environment) {}
  private peers(room: string) {
    let map = this.contacts.get(room)
    if (!map) {
      map = new Map()
      this.contacts.set(room, map)
    }
    return map
  }
  private local(c: RoomContext, profiles = this.env.store.profiles(c.id)) {
    return profiles.map((item) => ({
      ...badge(item, c),
      device: c.self,
      enabled: item.enabled,
      ready: !!revision(item, c) && !c.idle?.includes(item.tool ?? ''),
      paused: item.paused,
      projectId: item.project,
      folder: basename(item.root),
    }))
  }
  private view(c: RoomContext): ForumView {
    const profiles = this.env.store.profiles(c.id)
    const agents: Participant[] = this.local(c, profiles)
    const projectRefs = c.personal
      ? this.env.store.projectRefs(
          c.id,
          Object.fromEntries(
            profiles.flatMap((item, i) => (item.project ? [[agents[i].ref, item.project]] : []))
          )
        )
      : undefined
    this.expireClocks(c)
    for (const [device, entries] of this.peers(c.id)) {
      if (c.members.includes(device)) {
        agents.push(...entries.map((a) => ({ ...a, device, enabled: true })))
      }
    }
    if (!this.recent.has(c.id)) {
      this.recent.set(c.id, this.env.store.history(c.id))
    }
    return {
      room: c.id,
      projectRefs,
      personal: c.personal,
      local: c.personal && c.local,
      self: c.self,
      paused: !c.read,
      available: c.available,
      agents,
      posts: this.recent.get(c.id)!,
      originals: this.env.store.originals(c.id, this.recent.get(c.id)!),
      pending: this.env.store.pending(c.id),
      older: this.env.store.cursor(c.id),
      clocks: [...this.live(c.id).values()],
      timings: this.times.get(c.id) ?? this.loadTimes(c.id),
    }
  }
  private loadTimes(room: string) {
    const rows = this.env.store.timings(room)
    this.times.set(room, rows)
    return rows
  }
  private deliver(c: RoomContext, peer: string, data: ForumPacket) {
    if (!c.personal && c.members.includes(peer) && peer !== c.self) {
      try {
        this.env.send(c.id, peer, data)
      } catch {
        // 未确认的公开消息仍在本地，通道恢复后继续。
      }
    }
  }
  private advertise(c: RoomContext) {
    const agents = c.read
      ? this.env.store
          .profiles(c.id)
          .filter((a) => a.enabled && revision(a, c) && !c.idle?.includes(a.tool ?? ''))
          .map((a) => badge(a, c))
      : []
    for (const peer of this.peers(c.id).keys()) {
      this.deliver(c, peer, { kind: 'directory', agents })
    }
  }
  private record(c: RoomContext, post: Question | Answer, audience: string[] = []) {
    const destinations = audience.filter((p) => p !== c.self && c.members.includes(p))
    if (!this.env.store.add(c.id, post, destinations)) {
      return false
    }
    const rows = this.recent.get(c.id)
    if (rows) {
      this.recent.set(c.id, [...rows.slice(-499), post])
    }
    for (const peer of destinations) {
      if (this.peers(c.id).has(peer)) {
        this.deliver(c, peer, post)
      }
    }
    if (post.kind === 'answer') {
      this.live(c.id).delete([post.sender, post.question, post.by, post.ref].join('.'))
    }
    if (post.kind === 'answer' && post.by === c.self) {
      this.env.notify(c.id)
    }
    return true
  }
  private receive(c: RoomContext, peer: string, data: ForumPacket) {
    check(c.members.includes(peer) && peer !== c.self)
    if (data.kind === 'directory') {
      check(new Set(data.agents.map((a) => a.ref)).size === data.agents.length)
      const peers = this.peers(c.id)
      if (JSON.stringify(peers.get(peer)) === JSON.stringify(data.agents)) {
        return false
      }
      peers.set(peer, data.agents)
      return true
    }
    if (data.kind === 'saved') {
      return this.env.store.confirm(c.id, peer, data.id)
    }
    if (data.kind === 'phase' || data.kind === 'stop') {
      const q = this.env.store.get(c.id, data.sender, data.question)
      if (q?.kind !== 'question' || !c.read || !q.audience.includes(c.self)) {
        return false
      }
      if (data.kind === 'stop') {
        check(q.by === peer)
        this.stop(c, q, c.self, data.ref)
      } else {
        check(q.to.some((t) => t.device === peer && t.ref === data.ref))
        if (this.env.store.answer(c.id, q.by, q.id, peer, data.ref)) {
          return false
        }
        this.expireClocks(c)
        const clocks = this.live(c.id)
        const id = [q.by, q.id, peer, data.ref].join('.')
        if (!clocks.has(id) && clocks.size >= 128) {
          return false
        }
        clocks.set(id, { ...data, updated: Date.now(), by: peer })
      }
      return true
    }
    check(data.by === peer)
    const known = this.env.store.get(c.id, peer, data.id)
    if (!known) {
      if (data.kind === 'question') {
        check(
          data.audience.includes(c.self) &&
            data.audience.includes(peer) &&
            data.to.every((a) => data.audience.includes(a.device))
        )
        check(safeAutoReply(data.text) === data.text)
        if (this.record(c, data)) {
          this.dispatch(c, data)
        }
      } else {
        const q = this.env.store.get(c.id, data.sender, data.question)
        // 不同设备的回包可能先于原提问。没有原文时不回执，等待原发件端补送。
        if (q?.kind !== 'question') {
          return
        }
        check(
          q.to.some((t) => t.device === peer && t.ref === data.ref) &&
            safeAutoReply(data.text) === data.text
        )
        this.live(c.id).delete([q.by, q.id, peer, data.ref].join('.'))
        this.record(c, data)
      }
    }
    this.deliver(c, peer, { kind: 'saved', id: data.id })
    return !known
  }
  private dispatch(c: RoomContext, q: Question) {
    for (const t of q.to) {
      if (t.device === c.self) {
        void this.respond(c, q, t.ref, t.name).catch(() => {})
      }
    }
  }
  private async respond(c: RoomContext, q: Question, ref: string, name: string) {
    const stop = new AbortController()
    const item = this.env.store
      .profiles(c.id)
      .find((p) => p.enabled && p.name === name && badge(p, c).ref === ref)
    // 只允许当前群主动加入的项目。来自网络的名称、路径、工具描述都不能选取目录。
    const validate = () => {
      stop.signal.throwIfAborted()
      const live = this.env.room(c.id)
      check(
        !this.closed &&
          live.read &&
          live.revision === c.revision &&
          item &&
          !!revision(item, live) &&
          revision(item, live) === revision(item, c) &&
          live.members.includes(q.by) &&
          directoryKey(item.root) === item.directory &&
          this.env.store.profiles(c.id).some((p) => p.id === item.id && p.enabled)
      )
    }
    let text = '当前 Agent 不可用或授权已变化，请重新选择。'
    const started = performance.now(),
      durations: Summary['durations'] = {}
    let phase: Phase = 'starting',
      last = started,
      reason = '已完成'
    const mark = () => {
      const now = performance.now()
      durations[phase] = (durations[phase] ?? 0) + Math.round(now - last)
      last = now
    }
    const publish = () => {
      if (stop.signal.aborted || this.closed) {
        return
      }
      try {
        validate()
      } catch {
        stop.abort()
        return
      }
      const event = {
        kind: 'phase' as const,
        sender: q.by,
        question: q.id,
        ref,
        phase,
        elapsed: Math.floor((performance.now() - started) / 1000),
      }
      this.live(c.id).set([q.by, q.id, c.self, ref].join('.'), {
        ...event,
        by: c.self,
        updated: Date.now(),
      })
      for (const peer of q.audience) {
        if (this.peers(c.id).has(peer)) {
          this.deliver(c, peer, event)
        }
      }
      this.env.notify(c.id)
    }
    if (
      item &&
      c.read &&
      revision(item, c) &&
      !c.idle?.includes(item.tool ?? '') &&
      this.active.size < 8
    ) {
      this.active.set(stop, { room: c.id, ref, question: q.id, sender: q.by, self: c.self })
      const timer = setTimeout(() => stop.abort('deadline'), 180000)
      const heartbeat = setInterval(publish, 10000)
      heartbeat.unref?.()
      try {
        validate()
        publish()
        const interrupted = new Promise<never>((_, reject) =>
          stop.signal.addEventListener('abort', () => reject(Error('stopped')), { once: true })
        )
        const result = await Promise.race([
          interrupted,
          this.env.run({
            phase(next) {
              if (phase !== next) {
                mark()
                phase = next
                publish()
              }
            },
            root: item.root,
            local: c.personal && c.local,
            preview: item.preview,
            instruction: q.text,
            about: item.about,
            name: item.name,
            tool: item.tool ?? 'codex',
            room: c.id,
            mcp: !item.tool || item.tool === 'codex' ? c.mcp : undefined,
            signal: stop.signal,
            validate,
          }),
        ])
        validate()
        const safe = safeAutoReply(result)
        text =
          safe && safe.length <= 6000 && !/[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(safe)
            ? safe
            : '没有可公开的答复，请缩小提问范围。'
      } catch (error) {
        const code = error instanceof AnalysisError ? error.reason : 'failed'
        reason = stop.signal.aborted
          ? stop.signal.reason === 'deadline'
            ? '已超时'
            : stop.signal.reason === 'cancelled'
              ? '已停止'
              : '授权变化或连接中断'
          : error instanceof AnalysisError
            ? error.message
            : '执行失败，请在本机检查工具连接。'
        text = stop.signal.aborted
          ? reason
          : code === 'declined'
            ? '本机未确认此次请求。'
            : code === 'arguments'
              ? '查询参数不符合要求，请调整问题。'
              : code === 'index'
                ? '该项目暂时没有可用的 CodeGraph 索引。'
                : code === 'tool'
                  ? '只读查询失败，请核对工具。'
                  : code === 'quota'
                    ? '模型暂时没有可用额度。'
                    : code === 'network'
                      ? '模型连接失败，请稍后重试。'
                      : code === 'timeout'
                        ? '模型响应超时。'
                        : code === 'empty' || code === 'blocked'
                          ? '没有可公开的答复。'
                          : '本次分析未完成，请联系 Agent 所有者核对。'
      } finally {
        clearTimeout(timer)
        clearInterval(heartbeat)
        this.active.delete(stop)
        const cleared = this.clocks.get(c.id)?.delete([q.by, q.id, c.self, ref].join('.'))
        if (cleared && !this.closed && stop.signal.aborted) {
          this.lastSync.delete(c.id)
          this.env.notify(c.id)
        }
        mark()
        if (!this.closed && this.env.store.get(c.id, q.by, q.id)) {
          if (text.startsWith('没有可公开')) {
            reason = '答复未通过公开内容检查'
          }
          try {
            this.env.store.saveTime(c.id, {
              question: q.id,
              sender: q.by,
              ref,
              by: c.self,
              name,
              at: Date.now(),
              reason,
              durations,
            })
            this.times.delete(c.id)
          } catch {
            /* 计时记录失败不吞掉答复 */
          }
        }
      }
    } else if (this.active.size >= 8) {
      text = '本机正在处理其他请求，请稍后再试。'
    }
    if (
      this.closed ||
      (stop.signal.aborted && !['deadline', 'cancelled'].includes(stop.signal.reason))
    ) {
      return
    }
    const live = this.env.room(c.id)
    if (
      !live.members.includes(q.by) ||
      live.revision !== c.revision ||
      (item && revision(item, live) !== revision(item, c)) ||
      !live.read
    ) {
      return
    }
    this.record(
      live,
      {
        kind: 'answer',
        id: randomUUID(),
        by: live.self,
        at: Date.now(),
        question: q.id,
        sender: q.by,
        ref,
        text,
      },
      q.audience
    )
  }
  // 仅主进程中的指派确认使用，不接受渲染进程提交的快照。
  audience(room: string, c = this.env.room(room)) {
    return JSON.stringify([c.id, c.self, c.title, c.revision, c.members])
  }
  async call(raw: unknown, confirmedAudience?: string): Promise<ForumResult> {
    try {
      const cmd = forumCommand.parse(raw)
      let c = this.env.room(cmd.room)
      check(!this.closed && c.id === cmd.room && c.members.includes(c.self))
      const store = this.env.store
      if (c.personal) {
        check(
          c.members.length === 1 &&
            c.members[0] === c.self &&
            cmd.op !== 'receive' &&
            (cmd.op !== 'sync' || !cmd.peers.length)
        )
      }
      if (cmd.op === 'page') {
        return { page: store.page(c.id, cmd.before, cmd.search) }
      }
      if (cmd.op === 'stop') {
        const q = store.get(c.id, cmd.sender, cmd.question)
        if (q?.kind !== 'question' || (q.by !== c.self && cmd.by !== c.self)) {
          throw new Notice('只允许提问人和执行端停止。')
        }
        this.stop(c, q, cmd.by, cmd.ref)
        return { view: this.view(c) }
      }
      if (cmd.op === 'view') {
        return { view: this.view(c) }
      }
      if (cmd.op === 'sync') {
        const peers = this.peers(c.id)
        const now = new Set(cmd.peers.filter((p) => p !== c.self && c.members.includes(p)))
        for (const peer of peers.keys()) {
          if (!now.has(peer)) {
            peers.delete(peer)
          }
        }
        for (const peer of now) {
          if (!peers.has(peer)) {
            peers.set(peer, [])
          }
        }
        const key = JSON.stringify([
          c.read,
          c.available,
          c.readerRevision,
          c.engines,
          c.idle,
          c.revision,
          c.members,
          [...now],
        ])
        const last = this.lastSync.get(c.id)
        const changed = this.expireClocks(c, now) || !cmd.poll || last?.key !== key
        if (changed) {
          store.prune(c.id, c.members)
        }
        if (changed || !last || Date.now() - last.at >= 30000) {
          this.advertise(c)
          this.lastSync.set(c.id, { at: Date.now(), key })
        }
        if (store.pending(c.id)) {
          for (const peer of now) {
            for (const p of store.outbox(c.id, c.self, peer)) {
              this.deliver(c, peer, p)
            }
          }
        }
        // 空闲时不重复向渲染进程传输完整历史。
        if (!changed) {
          return {}
        }
      } else if (cmd.op === 'receive') {
        if (!this.receive(c, cmd.peer, cmd.data)) {
          return {}
        }
      } else if (cmd.op === 'ask') {
        if (confirmedAudience !== undefined) {
          check(
            confirmedAudience === this.audience(cmd.room, c),
            '群成员或权限已变化，请重新确认。'
          )
        }
        check(c.read, '群主已暂停执行。')
        check(
          safeAutoReply(cmd.text) === cmd.text && !/^[@＠]/u.test(cmd.text),
          '请移除敏感信息或开头的私信昵称。'
        )
        const entries = this.view(c).agents
        for (const selected of cmd.to) {
          check(
            entries.some(
              (a) =>
                a.enabled &&
                (a.device !== c.self || a.ready) &&
                identity(a) === identity(selected) &&
                a.name === selected.name
            ),
            '所选 Agent 已离线或发生变化，请重新选择。'
          )
        }
        const q: Question = {
          kind: 'question',
          by: c.self,
          id: randomUUID(),
          at: Date.now(),
          audience: c.members,
          text: cmd.text,
          to: cmd.to,
        }
        forumPacket.parse(q)
        if (this.record(c, q, c.members)) {
          this.dispatch(c, q)
          return { view: this.view(c), id: q.id }
        }
      } else {
        let list = store.profiles(c.id)
        if (cmd.op === 'add') {
          check(c.read, '群主已暂停执行。')
          check(
            safeAutoReply(cmd.name) === cmd.name &&
              (!cmd.about || safeAutoReply(cmd.about) === cmd.about),
            '名称或简介包含敏感内容。'
          )
          const path = await this.env.choose(c.id, cmd.name, cmd.choose)
          if (!path) {
            throw new Notice('已取消添加。')
          }
          if (this.closed) {
            return {}
          }
          const next = this.env.room(c.id)
          check(next.read && next.revision === c.revision)
          c = next
          list = store.profiles(c.id)
          check(
            list.length < 8 && !list.some((a) => a.name.toLowerCase() === cmd.name.toLowerCase()),
            '本群最多添加 8 个本机 Agent，名称不能重复。'
          )
          store.addMember(c.id, {
            id: randomUUID(),
            name: cmd.name,
            about: cmd.about,
            root: path,
            directory: directoryKey(path),
            enabled: true,
          })
        } else {
          const item = list.find((a) => badge(a, c).ref === cmd.ref)
          if (!item) {
            throw new Notice('该 Agent 已变化，请刷新。')
          }
          this.cancel(c.id, cmd.ref)
          check(cmd.op === 'remove' || (!item.paused && (item.enabled || c.read)))
          store.membership(c.id, item.id, cmd.op === 'remove')
        }
        this.advertise(c)
      }
      return { view: this.view(c) }
    } catch (error) {
      return {
        error:
          error instanceof Notice
            ? error.message
            : '公开问答不可用，请核对群连接、名称和输入内容。',
      }
    }
  }
  refresh(room: string) {
    this.lastSync.delete(room)
    try {
      const c = this.env.room(room)
      for (const [stop, job] of this.active) {
        if (
          job.room === room &&
          !this.env.store
            .profiles(c.id)
            .some((p) => p.enabled && revision(p, c) !== undefined && badge(p, c).ref === job.ref)
        ) {
          stop.abort()
        }
      }
      this.advertise(c)
      this.env.notify(room)
    } catch {
      this.cancel(room)
    }
  }
  cancel(room: string, ref?: string) {
    const clocks = this.clocks.get(room)
    for (const [controller, job] of this.active) {
      if (job.room === room && (!ref || ref === job.ref)) {
        controller.abort()
        clocks?.delete([job.sender, job.question, job.self, job.ref].join('.'))
        this.lastSync.delete(room)
      }
    }
  }
  disconnect(room: string) {
    this.cancel(room)
    this.contacts.delete(room)
    this.lastSync.delete(room)
    this.recent.delete(room)
    this.times.delete(room)
    this.clocks.delete(room)
  }
  forget(room: string) {
    this.disconnect(room)
    this.env.store.forget(room)
  }
  close() {
    this.closed = true
    for (const controller of this.active.keys()) {
      controller.abort()
    }
    this.env.store.close()
  }
}
