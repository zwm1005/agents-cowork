import { randomUUID, createHmac } from 'node:crypto'
import { z } from 'zod'
import type { PublishHandler, PublishState } from './pwa/agent-bridge'

import type { GroupLine, MobilePage } from './pwa/agent-bridge'
import type { Forum } from './forum/service'
import type { Item } from './protocol'
import { visible } from './pwa/visible'
type Destination = { id: string; title: string; personal?: boolean }
type GroupSource = {
  legacySelf?: (id: string) => string | undefined
  forum: () => Forum
  chat: (room: string) => Item[]
  names: (room: string) => Map<string, string>
  refresh: (room: string) => void
}
export type Broadcast = { room: string; body: string; id: string }
const outcome = z.enum(['published', 'some', 'noPeers', 'uncertain'])
const digest = (scope: string, key: string) => createHmac('sha256', scope).update(key).digest('hex')

// 手机只能选择当前授权下的一项。渲染进程收到通知后再领取，排队时撤权也不会投递。
export function phonePublisher(
  list: () => Destination[],
  notify: (id: string) => void,
  source?: GroupSource
) {
  const jobs = new Map<
    string,
    { take: () => Broadcast | undefined; finish: (value: PublishState) => void }
  >()
  const recent = new Map<string, number>()
  const destinations = (scope: string, all = false) => {
    const rooms = list().filter((r) => all || !r.personal)
    return rooms.map(({ id, title, personal }) => {
      const key = digest(scope, JSON.stringify([id, title]))
      return {
        id,
        personal,
        key,
        label: rooms.some((r) => r.id !== id && r.title === title)
          ? title + ' · ' + key.slice(0, 6)
          : title,
      }
    })
  }
  function available(id: string, scope: string, permission?: string) {
    const self = source!.legacySelf?.(id)
    if (self) {
      const view: import('./forum/wire').ForumView = {
        room: id,
        self,
        paused: true,
        available: false,
        agents: [],
        posts: [],
        pending: 0,
      }
      return Promise.resolve({ view, agents: [], names: source!.names(id), audience: '' })
    }
    const forum = source!.forum()
    const audience = forum.audience(id)
    return forum.call({ op: 'view', room: id }).then(({ view }) => {
      if (!view) {
        throw Error('expired')
      }
      const names = source!.names(id)
      const agents = (!permission || view.paused ? [] : view.agents)
        .filter((a) => a.enabled && (a.device !== view.self || a.ready))
        .map(({ name, device, ref }) => ({
          key: digest(scope, JSON.stringify([permission, audience, name, device, ref])),
          name,
          owner: names.get(device) ?? '群成员',
          device,
          ref,
        }))
      return { agents, audience, names, view }
    })
  }
  async function records(id: string, scope: string, query = '', author = '', offset = 0) {
    const { view, names } = await available(id, scope)
    const self = names.get(view.self)
    const lines: GroupLine[] = []
    let latest: GroupLine | undefined
    let mentionAt = 0
    const add = (key: string, by: string, text: string, at: number, mentioned = false) => {
      text = visible(text, 6000)
      const line = { key: digest(scope, id + key), by, text, at, mentioned }
      if (!latest || latest.at < at) {
        latest = line
      }
      if (mentioned) {
        mentionAt = Math.max(mentionAt, at)
      }
      if (
        (!author || by === author) &&
        (!query || (by + ' ' + text).toLowerCase().includes(query))
      ) {
        lines.push(line)
      }
    }
    for (const m of source!.chat(id)) {
      if (m.type === 'chat') {
        const mention = !!(
          self &&
          !m.mine &&
          m.text
            .match(/^\[提醒 ([^\]]+)\] /)?.[1]
            .split('、')
            .includes(self)
        )
        add(
          'c' + m.id,
          m.mine ? '我' : m.peerName || names.get(m.peer ?? '') || '群成员',
          m.text,
          m.at,
          mention
        )
      }
    }
    const all = [...view.posts]
    let before = view.older
    while (before && (query || author || offset + 32 >= all.length)) {
      const { page } = await source!.forum().call({ op: 'page', room: id, before })
      if (!page) {
        break
      }
      all.push(...page.posts)
      before = page.older
    }
    for (const p of all) {
      const owner = p.by === view.self ? '我' : (names.get(p.by) ?? '群成员')
      if (p.kind === 'question') {
        add(p.by + p.id, owner, p.to.map((a) => '@' + a.name).join(' ') + ' ' + p.text, p.at)
      } else {
        const q = all.find((q) => q.kind === 'question' && q.id === p.question && q.by === p.sender)
        const name =
          q?.kind === 'question'
            ? q.to.find((a) => a.device === p.by && a.ref === p.ref)?.name
            : undefined
        add(p.by + p.id, (name ?? 'Agent') + ' · ' + owner, p.text, p.at)
      }
    }
    lines.sort((a, b) => b.at - a.at)
    return {
      latest,
      mentionAt,
      lines: lines.slice(offset, offset + 24),
      more: lines.length > offset + 24 || !!before,
    }
  }
  const publish: PublishHandler = async (scope, req, valid, grants) => {
    if (!valid()) {
      return { error: 'denied' }
    }
    const legacy = req.action === 'destinations' || req.action === 'publish'
    const rooms = destinations(scope, !legacy)
    if (req.action === 'browse') {
      if (!source) {
        return { error: 'unavailable' }
      }
      const groups = []
      for (const { id, key, label, personal } of rooms) {
        if (!valid()) {
          return { error: 'denied' }
        }
        const query = req.search?.trim().toLowerCase() ?? ''
        const match = label.toLowerCase().includes(query)
        try {
          const { latest, mentionAt, lines } = await records(id, scope, match ? '' : query)
          const preview = (line?: GroupLine) => line && { ...line, text: line.text.slice(0, 120) }
          if (match || lines.length) {
            groups.push({
              key,
              label,
              personal,
              latest: preview(latest),
              mentionAt,
              match: match ? undefined : preview(lines[0]),
            })
          }
        } catch {
          // 读取期间断开的群不会阻止其他群同步。
          continue
        }
      }
      if (!valid()) {
        return { error: 'denied' }
      }
      return { groups }
    }
    if (req.action === 'destinations') {
      return { choices: rooms.map(({ key, label }) => ({ key, label })) }
    }
    const target = rooms.find((r) => r.key === req.destination)
    if (!target) {
      return { error: 'expired' }
    }
    if (req.action === 'history') {
      if (!source) {
        return { error: 'unavailable' }
      }
      const { lines, more } = await records(
        target.id,
        scope,
        req.search?.trim().toLowerCase(),
        req.author,
        req.offset
      )
      const { agents, view, names } = await available(target.id, scope, grants?.dispatching)
      if (!valid() || !destinations(scope, true).some((r) => r.key === target.key)) {
        return { error: 'expired' }
      }
      const page: MobilePage = {
        lines,
        more,
        members: [...names].filter(([id]) => id !== view.self).map(([, name]) => name),
        agents: agents.map(({ key, name, owner }) => ({ key, name, owner })),
        active: (view.clocks ?? []).map(
          (c) => view.agents.find((a) => a.ref === c.ref && a.device === c.by)?.name ?? 'Agent'
        ),
        postKey: grants?.posting
          ? destinations(grants.posting).find((r) => r.id === target.id)?.key
          : undefined,
      }
      return { page }
    }
    const id = digest(scope, req.requestId).slice(0, 32)
    const now = Date.now()
    for (const [key, until] of recent) {
      if (until < now) {
        recent.delete(key)
      }
    }
    if (recent.has(id)) {
      return { outcome: 'uncertain' }
    }
    if (jobs.size >= 16 || recent.size >= 2048) {
      return { error: 'unavailable' }
    }
    recent.set(id, now + 180000)
    if (req.action === 'dispatch') {
      if (!source || !grants?.dispatching) {
        return { error: 'denied' }
      }
      const { agents, audience } = await available(target.id, scope, grants.dispatching)
      const to = agents
        .filter((a) => req.targets.includes(a.key))
        .map(({ name, device, ref }) => ({ name, device, ref }))
      if (
        !valid() ||
        !to.length ||
        to.length !== req.targets.length ||
        !destinations(scope, true).some((r) => r.key === target.key)
      ) {
        return { error: 'expired' }
      }
      const result = await source
        .forum()
        .call({ op: 'ask', room: target.id, text: req.body, to }, audience)
      if (!result.id) {
        return { error: 'expired' }
      }
      source.refresh(target.id)
      return { accepted: true }
    }
    const key = randomUUID()
    return new Promise((resolve) => {
      let claimed = false
      const finish = (value: PublishState) => {
        clearTimeout(expiry)
        jobs.delete(key)
        resolve({ outcome: value })
      }
      const expiry = setTimeout(() => finish('uncertain'), 6000)
      jobs.set(key, {
        finish,
        take() {
          if (
            claimed ||
            !valid() ||
            Date.now() > now + 6000 ||
            !destinations(scope).some((r) => r.key === target.key)
          ) {
            finish('uncertain')
            return
          }
          claimed = true
          return { room: target.id, id, body: req.body }
        },
      })
      try {
        notify(key)
      } catch {
        finish('uncertain')
      }
    })
  }
  return {
    publish,
    take: (key: string) => jobs.get(key)?.take(),
    finish: ({ key, result }: { key: string; result: unknown }) =>
      jobs.get(key)?.finish(outcome.parse(result)),
  }
}
