import type { Rooms } from '../room-store'
import { namesFor, groupPermits, type RoomCard } from '../protocol'
import type { ManagedGroup, MemberGrant } from './management'
import { mcpGrant } from './mcp-grant'
import { z } from 'zod'
import type { ResolvedAgent, createAgentRegistry } from './registry'
import type { ExecutionContext } from './contracts'
import {
  GroupPolicyStore,
  previewGroupMigration,
  groupReadTarget,
  localTarget,
  remoteTarget,
  type GroupTarget,
} from './policy'
import { isDeepStrictEqual } from 'node:util'

// 旧授权库兼容层。该格式只用于旧版记录，不属于桌面 IPC。
export const legacyChange = z.strictObject({
  op: z.literal('groupGrant'),
  mcp: mcpGrant.optional(),
  groupId: z.string().regex(/^[0-9a-f]{32}$/),
  principal: z.string().regex(/^[0-9A-F]{8}$/),
  revision: z.number().int().nonnegative(),
  mode: z.enum(['off', 'groupRead', 'local', 'remoteText']),
  agentRef: z.uuid().optional(),
})
export type Change = z.infer<typeof legacyChange>
type LegacyGroup = ManagedGroup & {
  members: MemberGrant[]
  limit?: RoomCard['limit']
  migration: 'unmigrated' | 'pending' | 'active'
}
type Setup = {
  rooms: Rooms
  policy: GroupPolicyStore
  enabled: () => boolean
  owner: ExecutionContext
  registry: ReturnType<typeof createAgentRegistry>
  workspace: (agentRef: string) => string | undefined
  dshFingerprint: (root: string) => Promise<string | undefined>
  confirm: (title: string, detail: string) => Promise<boolean>
  invalidate: (groupId: string, principal?: string) => void
  outbound: () => boolean
  writes?: boolean
}

export function manageGroups(o: Setup) {
  const { rooms, policy, registry, owner } = o
  const entries = () => registry.settings.list(owner)
  const builtin = (kind: 'codex' | 'dsh') =>
    entries().find((row) => row.definition.source === 'desktop' && row.definition.kind === kind)
  function availability(target: GroupTarget) {
    const entry = entries().find((r) => r.agentRef === target.agent.agentRef)
    if (
      !entry ||
      entry.revision !== target.agent.revision ||
      (target.mode === 'local' && o.writes === false) ||
      (target.mode === 'remoteText' && !o.outbound())
    ) {
      return
    }
    if (entry.canDelegate) {
      return 'ready'
    }
    if (entry.reconnecting || entry.recoverable) {
      return 'waiting'
    }
  }
  function decorate(cards: RoomCard[]): RoomCard[] {
    return cards.map((card) => {
      const state = policy.status(card.id)
      if (state === 'unmigrated') {
        return card
      }
      const agentGrants: Record<string, number> = {}
      const agentWaiting: Record<string, number> = {}
      if (state === 'active') {
        for (const member of policy.snapshot(card.id).members) {
          const status = member.target && availability(member.target)
          if (status) {
            try {
              policy.grant(policy.context(card.id, member.principal))
              const members = status === 'ready' ? agentGrants : agentWaiting
              members[member.principal] = member.grantRevision
            } catch {
              // 原目录、群身份或授权已失效，不恢复旧名单。
            }
          }
        }
      }
      return {
        ...card,
        allowed: Object.keys(agentGrants),
        local: undefined,
        autoRead: false,
        agentGrants,
        ...(Object.keys(agentWaiting).length ? { agentWaiting } : {}),
      }
    })
  }
  function list(): LegacyGroup[] {
    return rooms.list().map((card) => {
      const room = rooms.get(card.id)
      const names = namesFor(room)
      const migration = policy.status(card.id)
      const snapshot = migration !== 'unmigrated' ? policy.snapshot(card.id) : undefined
      const members: MemberGrant[] = room.directory.entries
        .filter((e) => e.device !== room.self)
        .map(({ device: principal }) => {
          const name = names.get(principal) ?? principal
          if (snapshot) {
            const saved = snapshot.members.find((e) => e.principal === principal)
            const t = saved?.target
            let available = false
            if (t && migration === 'active' && availability(t) === 'ready') {
              try {
                policy.grant(policy.context(card.id, principal))
                available = true
              } catch {
                // 仍展示旧授权，便于本机撤销。
              }
            }
            return {
              principal,
              name,
              available,
              mode: t?.mode ?? 'off',
              ...(t?.mode === 'groupRead' && t.mcp ? { mcp: t.mcp } : {}),
              revision: saved?.grantRevision ?? 0,
              agentRef: t?.agent.agentRef,
              workspace: t && t.mode !== 'remoteText' ? t.root : undefined,
            }
          }
          const local = card.local?.devices.includes(principal)
          const enabled = card.allowed.includes(principal)
          const dsh = card.local?.dsh?.includes(principal)
          return {
            principal,
            name,
            revision: 0,
            mode: !enabled ? 'off' : local ? 'local' : 'groupRead',
            agentRef: enabled ? builtin(dsh ? 'dsh' : 'codex')?.agentRef : undefined,
            available: !!(
              enabled &&
              groupPermits(card.limit, local ? 'local' : 'groupRead') &&
              (o.enabled() || (process.platform === 'win32' && dsh))
            ),
            workspace: local ? card.local?.path : enabled ? card.root : undefined,
          }
        })
      return {
        id: card.id,
        title: card.title,
        root: card.root,
        migration,
        members,
        limit: card.limit,
      }
    })
  }
  async function resolve(id: string, groupId: string, principal: string) {
    const agent = await registry.resolve(
      { entry: 'group', scopeId: groupId, principal, grantRevision: 1 },
      id
    )
    if (!agent) {
      throw Error('请先在本机完成 Agent 检测和委托验证')
    }
    return agent
  }
  async function requested(change: Change, card: RoomCard): Promise<GroupTarget | undefined> {
    const { agentRef, mode, principal } = change
    if (change.mcp && mode !== 'groupRead') {
      throw Error('仅只读分析可以选择工具')
    }
    if (mode === 'off') {
      return
    }
    if (!groupPermits(card.limit, mode, !!change.mcp)) {
      throw Error('超出群主设置的权限上限')
    }
    if (mode === 'local' && o.writes === false) {
      throw Error('本机执行已暂停')
    }
    const id = mode === 'groupRead' ? builtin('codex')?.agentRef : agentRef
    if (!id) {
      throw Error('请选择可用的 Agent')
    }
    const agent = await resolve(id, card.id, principal)
    if (mode === 'groupRead' && agent.features.includes('isolatedAnalysis')) {
      return groupReadTarget(agent, card.root, change.mcp)
    }
    if (mode === 'remoteText' && agent.kind === 'a2a' && o.outbound()) {
      return remoteTarget(agent)
    }
    if (mode === 'local' && agent.kind !== 'a2a' && agent.features.includes('start')) {
      const root = o.workspace(id)
      if (!root) {
        throw Error('请先在 Agent 详情中选择工作区')
      }
      const fp = agent.kind === 'dsh' ? await o.dshFingerprint(root) : undefined
      if (agent.kind === 'dsh' && !fp) {
        throw Error('请先在 DeepSeek Harness 打开这个工作区')
      }
      return localTarget(agent, root, fp)
    }
    throw Error('当前实例不支持该授权方式')
  }
  async function preview(card: RoomCard, principal: string) {
    const find = async (kind: 'codex' | 'dsh') => {
      const agent = builtin(kind)
      return agent?.canDelegate
        ? resolve(agent.agentRef, card.id, principal).catch(() => undefined)
        : undefined
    }
    const codex = await find('codex')
    const dsh = await find('dsh')
    const sources = {
      codexEnabled: o.enabled(),
      windows: process.platform === 'win32',
      codex,
      dsh:
        dsh && card.local
          ? { ...dsh, dshFingerprint: await o.dshFingerprint(card.local.path) }
          : undefined,
    }
    return { sources, ...previewGroupMigration(rooms, card.id, sources) }
  }
  async function change(input: Change) {
    const { groupId: id, principal, revision } = input
    const card = rooms.list().find((c) => c.id === id)
    if (card?.mode) {
      throw Error('群权限由群主统一设置')
    }
    if (
      !card ||
      !rooms
        .get(id)
        .directory.entries.some((e) => e.device === principal && e.device !== rooms.get(id).self)
    ) {
      throw Error('成员已变化，请刷新')
    }
    const state = policy.status(id)
    const target = await requested(input, card)
    if (state === 'unmigrated') {
      if (revision !== 0) {
        throw Error('成员授权已更新')
      }
      const before = await preview(card, principal)
      const names = namesFor(rooms.get(id))
      const blocked = before.blocked.filter((d) => d !== principal)
      const count = before.snapshot.members.filter(
        (m) => m.target && m.principal !== principal
      ).length
      const note = blocked.length
        ? '以下成员的助手或旧授权无法验证，切换后将关闭其授权：' +
          blocked.map((d) => names.get(d) ?? d).join('、')
        : ''
      const approved = await o.confirm(
        '将「' + card.title + '」切换到 Agent 管理？',
        [
          '本次调整 ' +
            (names.get(principal) ?? principal) +
            '，其他成员保留 ' +
            count +
            ' 项已核验的授权。',
          note,
          '旧版自动执行名单将清空。本群进行中的任务会停止，旧对话不能自动续接。后续请在 Agent 管理中调整权限。',
        ]
          .filter(Boolean)
          .join('\n')
      )
      if (!approved) {
        throw Error('已取消切换')
      }
      const fresh = await preview(card, principal)
      if (
        !isDeepStrictEqual(before.snapshot, fresh.snapshot) ||
        !isDeepStrictEqual(before.blocked, fresh.blocked) ||
        !isDeepStrictEqual(target, await requested(input, card))
      ) {
        throw Error('迁移预览已变化，请重新确认')
      }
      o.invalidate(id)
      policy.stage(id, fresh.sources, before.snapshot, principal)
    }
    if (state !== 'active') {
      if (state === 'pending') {
        const saved = policy.snapshot(id)
        const member = saved.members.find((m) => m.principal === principal)
        if (member?.grantRevision !== revision) {
          throw Error('授权已更新，请刷新后重试')
        }
        const names = namesFor(rooms.get(id))
        const retained = saved.members
          .filter((m) => m.target && m.principal !== principal)
          .map((m) => names.get(m.principal) ?? m.principal)
        const approved = await o.confirm(
          '继续上次中断的授权切换？',
          [
            '本次调整 ' + (names.get(principal) ?? principal) + '。',
            retained.length ? '保留以下成员原有的授权：' + retained.join('、') + '。' : '',
            '将清空旧版授权并核对已保存的成员和目录。无法核对时保持暂停。',
          ]
            .filter(Boolean)
            .join('\n')
        )
        if (!approved) {
          throw Error('已取消切换')
        }
        if (
          !isDeepStrictEqual(target, await requested(input, card)) ||
          !isDeepStrictEqual(saved, policy.snapshot(id))
        ) {
          throw Error('执行环境已变化，请重新选择')
        }
        // 从另一名成员恢复时，也必须先撤下此人的旧授权，再尝试写入旧版名单。
        if (member.target) {
          policy.revoke({ entry: 'group', scopeId: id, principal, grantRevision: revision })
        }
      }
      rooms.allow({ id, devices: [], autoRead: false })
      policy.activate(id, { principal, target })
      policy.syncMembers(id)
      return
    }
    const ctx = policy.context(id, principal)
    if (state === 'active' && revision !== ctx.grantRevision) {
      throw Error('授权已更新，请刷新后重试')
    }
    if (target && !isDeepStrictEqual(target, await requested(input, card))) {
      throw Error('执行环境已变化，请重新选择')
    }
    o.invalidate(id, principal)
    if (target) {
      policy.assign(ctx, target)
    } else {
      policy.revoke(ctx)
    }
  }
  return { decorate, list, change }
}
