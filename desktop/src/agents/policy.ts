import { mcpGrant, storedMcpGrant, type McpGrant } from './mcp-grant'
import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { peerID, projectID, taskID, groupPermits, type Ceiling } from '../protocol'
import type { Rooms } from '../room-store'
import type { Cipher } from '../tasks/store'
import {
  driverKind,
  ref as agentRef,
  runRequest,
  type RunRequest,
  type TrustedContext,
} from './contracts'

// 仅接受受信注册表返回的身份。显示名、启动参数、凭据、当前能力均不写入授权表。
const ref = z.string().min(1).max(1024)
const sha = z.string().regex(/^[0-9a-f]{64}$/)
const revision = z.number().int().positive()
const instance = z.object({
  agentRef,
  kind: driverKind,
  source: z.enum(['desktop', 'cli', 'custom', 'opencode', 'qoder', 'workbuddy', 'remote']),
  revision,
  accountRef: ref,
  fingerprint: ref,
  version: ref,
})
export type AgentIdentity = z.infer<typeof instance>
type CurrentInstance = AgentIdentity & { dshFingerprint?: string }
const path = z.string().min(1).max(32768)
const directory = { root: path, folder: ref }
const reader = z.strictObject({
  mode: z.literal('groupRead'),
  mcp: mcpGrant.optional(),
  agent: instance.extend({ kind: z.literal('codex'), source: z.literal('desktop') }),
  ...directory,
})
const local = z
  .strictObject({
    mode: z.literal('local'),
    agent: instance.extend({
      kind: z.enum(['codex', 'dsh', 'claude', 'acp']),
      source: z.enum(['desktop', 'cli', 'custom', 'opencode', 'qoder', 'workbuddy']),
    }),
    ...directory,
    workspaceRef: sha,
    dshFingerprint: sha.optional(),
  })
  .refine((t) => (t.agent.kind === 'dsh') === !!t.dshFingerprint)
const remote = z.strictObject({
  mode: z.literal('remoteText'),
  agent: instance.extend({ kind: z.literal('a2a'), source: z.literal('remote') }),
})
export const groupTarget = z.discriminatedUnion('mode', [reader, local, remote])
export type GroupTarget = z.infer<typeof groupTarget>
type Sources = {
  codexEnabled: boolean
  windows: boolean
  codex?: AgentIdentity
  dsh?: CurrentInstance
}
type GroupRooms = Pick<Rooms, 'get' | 'list' | 'check'>
const member = z.strictObject({
  principal: peerID,
  memberRef: sha,
  grantRevision: revision,
  target: groupTarget.optional(),
})
const snapshot = z.strictObject({
  scopeId: taskID,
  groupRef: sha,
  project: projectID,
  workdir: path.optional(),
  autoRead: reader.optional(),
  members: z.array(member).max(7),
})
export type GroupSnapshot = z.infer<typeof snapshot>

function hash(...parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

// 与 Rooms.folder 保持同一检查。路径相同、目录被删后重建也需要再次授权。
function folder(root: string) {
  const stat = lstatSync(root, { bigint: true })
  if (!stat.isDirectory() || realpathSync(root) !== root) {
    throw Error('工作目录变更，请重新选择')
  }
  return [stat.dev, stat.ino, stat.birthtimeNs].join('-')
}

export function groupReadTarget(agent: AgentIdentity, root: string, mcp?: McpGrant) {
  return reader.parse({
    mode: 'groupRead',
    agent,
    root,
    folder: folder(root),
    ...(mcp ? { mcp } : {}),
  })
}

export function localTarget(current: AgentIdentity, root: string, dshFingerprint?: string) {
  const agent = instance.parse(current)
  const identity = folder(root)
  return local.parse({
    mode: 'local',
    agent,
    root,
    folder: identity,
    workspaceRef: hash(agent, root, identity, dshFingerprint),
    ...(dshFingerprint !== undefined ? { dshFingerprint } : {}),
  })
}

export function remoteTarget(agent: AgentIdentity) {
  return remote.parse({ mode: 'remoteText', agent })
}

function group(rooms: GroupRooms, scopeId: string) {
  const card = rooms.list().find((c) => c.id === scopeId)
  const room = rooms.get(scopeId)
  const entries = room.directory.entries
  const me = entries.find((e) => e.device === room.self)
  if (
    !card ||
    room.id !== scopeId ||
    room.project !== card.project ||
    !me ||
    new Set(entries.map((e) => e.device)).size !== entries.length
  ) {
    throw Error('群身份不匹配')
  }
  const groupRef = hash(room.id, room.project, room.signer, room.seed, me.device, me.key)
  const members = entries
    .filter((e) => e !== me)
    .map((e) => ({
      principal: e.device,
      memberRef: hash(groupRef, e.device, e.key),
      grantRevision: 1,
    }))
  return { card, groupRef, members }
}

// 使用旧授权仓库的实际校验路径，不通过列表推断目录身份，也不预约消息或扣减限额。
export function previewGroupMigration(rooms: GroupRooms, scopeId: string, sources: Sources) {
  const { card, groupRef, members } = group(rooms, scopeId)
  const blocked: string[] = []
  const data: GroupSnapshot = { scopeId, groupRef, project: card.project, members }
  if (card.workdir) {
    data.workdir = card.workdir
  }
  for (const entry of data.members) {
    const device = entry.principal
    if (!card.allowed.includes(device)) {
      continue
    }
    try {
      const dsh = !!card.local?.dsh?.includes(device)
      if (!sources.codexEnabled && !(sources.windows && dsh)) {
        throw Error('旧自动处理已暂停')
      }
      const old = rooms.check(
        { room: scopeId, project: card.project, device },
        false,
        sources.codexEnabled
      )
      if (
        old.local !== !!card.local?.devices.includes(device) ||
        old.root !== (old.local ? card.local?.path : card.root) ||
        !!old.dshFingerprint !== dsh
      ) {
        throw Error('群授权变更')
      }
      if (dsh) {
        if (
          !old.local ||
          sources.dsh?.kind !== 'dsh' ||
          sources.dsh.source !== 'desktop' ||
          old.dshFingerprint !== sources.dsh.dshFingerprint
        ) {
          throw Error('DeepSeek 项目身份不匹配')
        }
        entry.target = localTarget(sources.dsh, old.root, old.dshFingerprint)
      } else if (sources.codex?.kind === 'codex' && sources.codex.source === 'desktop') {
        entry.target = old.local
          ? localTarget(sources.codex, old.root)
          : groupReadTarget(sources.codex, old.root)
      } else {
        throw Error('旧 Codex 实例不可用')
      }
    } catch {
      // 暂停、目录变化、不可验证的实例一律保持关闭，不自动转为另一种模式。
      blocked.push(device)
    }
  }
  if (
    card.autoRead &&
    sources.codexEnabled &&
    sources.codex?.kind === 'codex' &&
    sources.codex.source === 'desktop' &&
    !blocked.length
  ) {
    data.autoRead = groupReadTarget(sources.codex, card.root)
  }
  return { snapshot: snapshot.parse(data), blocked }
}

// 同一成员改派也属于先撤销、再新增。直接比较人数会漏掉权限升级和实例替换。
export function compareGroupGrants(before: GroupSnapshot, after: GroupSnapshot) {
  function missing(a: GroupSnapshot, b: GroupSnapshot) {
    return a.members
      .filter(
        (m) =>
          m.target &&
          !b.members.some(
            (other) =>
              a.scopeId === b.scopeId &&
              a.groupRef === b.groupRef &&
              a.project === b.project &&
              m.principal === other.principal &&
              m.memberRef === other.memberRef &&
              isDeepStrictEqual(m.target, other.target)
          )
      )
      .map((m) => m.principal)
  }
  const added = missing(after, before)
  const removed = missing(before, after)
  const autoReadAdded =
    !!after.autoRead &&
    (before.groupRef !== after.groupRef || !isDeepStrictEqual(before.autoRead, after.autoRead))
  return { added, removed, autoReadAdded, expanded: added.length > 0 || autoReadAdded }
}

const record = z.strictObject({
  version: z.literal(1),
  state: z.enum(['pending', 'active']),
  revision,
  snapshot,
})
type RecordV1 = z.infer<typeof record>

// 旧成员授权与自动只读模板可能使用后来保留的名称。只在读取时停用冲突工具。
const storedReader = reader.extend({ mcp: storedMcpGrant.optional() }).transform((target) => {
  if (target.mcp && !mcpGrant.safeParse(target.mcp).success) {
    delete target.mcp
  }
  return target
})
const storedRecord = record.extend({
  snapshot: snapshot.extend({
    autoRead: storedReader.optional(),
    members: z.array(member.extend({
      target: z.union([storedReader, local, remote]).optional(),
    })).max(7),
  }),
})

function enforceLimit(target: GroupTarget, limit?: Ceiling) {
  if (!groupPermits(limit, target.mode, target.mode === 'groupRead' && !!target.mcp)) {
    throw Error('超出群主设置的权限上限')
  }
}
function verifyTarget(target: GroupTarget, projectRoot: string) {
  if (target.mode === 'remoteText') {
    return
  }
  const rebuilt =
    target.mode === 'groupRead'
      ? groupReadTarget(target.agent, projectRoot, target.mcp)
      : localTarget(target.agent, target.root, target.dshFingerprint)
  if (!isDeepStrictEqual(target, rebuilt)) {
    throw Error('工作目录或工作区引用已变更')
  }
}

// 只有桌面主进程可写。调用者负责提供独立本机数据库和与 Rooms 相同的系统密钥封装。
// 迁移标记与授权分开，授权行丢失时不能再次导入旧配置。并发保存用修订号防止旧页面覆盖撤权。
export class GroupPolicyStore {
  constructor(
    private db: DatabaseSync,
    private vault: () => Cipher,
    private rooms: GroupRooms
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_group_migration(scope TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS agent_group_policy(
        scope TEXT PRIMARY KEY, revision INTEGER NOT NULL, body BLOB NOT NULL
      );
    `)
  }

  private read(scope: string) {
    const row = this.db
      .prepare('SELECT revision,body FROM agent_group_policy WHERE scope=?')
      .get(scope)
    if (!row) {
      throw Error('缺少群授权记录')
    }
    const data = storedRecord.parse(JSON.parse(this.vault().open(Buffer.from(row.body as Uint8Array))))
    if (data.snapshot.scopeId !== scope || data.revision !== row.revision) {
      throw Error('群授权记录不匹配')
    }
    return data
  }

  private save(data: RecordV1) {
    const old = data.revision
    data.revision++
    const body = this.vault().seal(JSON.stringify(record.parse(data)))
    const result = this.db
      .prepare('UPDATE agent_group_policy SET revision=?,body=? WHERE scope=? AND revision=?')
      .run(data.revision, body, data.snapshot.scopeId, old)
    if (result.changes !== 1) {
      throw Error('群授权已变更，请重新核对')
    }
  }

  status(scopeId: string) {
    const seen = this.db.prepare('SELECT 1 FROM agent_group_migration WHERE scope=?').get(scopeId)
    return seen ? this.read(scopeId).state : 'unmigrated'
  }
  snapshot(scopeId: string) {
    return this.read(scopeId).snapshot
  }
  // 忘记群时先清空授权，重新入群必须重新确认，不能重新启用原成员授权。
  clear(scopeId: string) {
    const data = this.read(scopeId)
    delete data.snapshot.autoRead
    for (const member of data.snapshot.members) {
      member.grantRevision++
      delete member.target
    }
    this.save(data)
  }
  disableAgent(agentRef: string) {
    for (const row of this.db.prepare('SELECT scope FROM agent_group_migration').all()) {
      const data = this.read(String(row.scope))
      let changed = false
      if (data.snapshot.autoRead?.agent.agentRef === agentRef) {
        delete data.snapshot.autoRead
        changed = true
      }
      for (const member of data.snapshot.members) {
        if (member.target?.agent.agentRef === agentRef) {
          member.grantRevision++
          delete member.target
          changed = true
        }
      }
      if (changed) {
        this.save(data)
      }
    }
  }

  // 保存前主进程应暂停本群执行。再次读取 v1 比对，拒绝直接信任页面传来的授权。
  stage(scopeId: string, sources: Sources, confirmed: GroupSnapshot, replacing?: string) {
    const fresh = previewGroupMigration(this.rooms, scopeId, sources).snapshot
    if (!isDeepStrictEqual(confirmed, fresh)) {
      throw Error('迁移预览已变更')
    }
    // 切换中断后可能从另一名成员继续。先随迁移标记一并撤下原授权，
    // 新授权仅在本次明确选择且成功激活后生效。
    if (replacing) {
      const member = fresh.members.find((m) => m.principal === replacing)
      if (!member) {
        throw Error('未找到群成员')
      }
      delete member.target
    }
    const data: RecordV1 = { version: 1, state: 'pending', revision: 1, snapshot: fresh }
    const body = this.vault().seal(JSON.stringify(data))
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('INSERT INTO agent_group_migration VALUES(?)').run(scopeId)
      this.db.prepare('INSERT INTO agent_group_policy VALUES(?,1,?)').run(scopeId, body)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private check(data: RecordV1) {
    const current = group(this.rooms, data.snapshot.scopeId)
    if (
      current.groupRef !== data.snapshot.groupRef ||
      current.card.autoRead ||
      current.card.allowed.length ||
      current.card.local
    ) {
      throw Error('请先核对群身份并关闭旧版自动授权')
    }
    return current
  }

  // 先由调用方用 Rooms.allow 清空 v1。中途退出最多停在 pending，不会两边同时执行。
  activate(scopeId: string, change?: { principal: string; target?: GroupTarget }) {
    const data = this.read(scopeId)
    const { members, card } = this.check(data)
    if (data.state !== 'pending') {
      throw Error('群已迁移')
    }
    // 首次编辑和启用写入同一份授权记录。中途退出不会短暂启用准备撤销的旧授权。
    if (change) {
      const entry = data.snapshot.members.find((m) => m.principal === change.principal)
      if (!entry) {
        throw Error('未找到群成员')
      }
      entry.grantRevision++
      if (change.target) {
        entry.target = groupTarget.parse(change.target)
        enforceLimit(entry.target, card.limit)
      } else {
        delete entry.target
      }
    }
    for (const entry of data.snapshot.members) {
      if (!members.some((m) => m.memberRef === entry.memberRef)) {
        throw Error('授权成员已变更')
      }
      if (entry.target) {
        verifyTarget(entry.target, card.root)
      }
    }
    data.state = 'active'
    this.save(data)
  }

  // 只给真正的新成员补充原项目只读权限。保留撤权记录，重启和再次同步均不能恢复权限。
  syncMembers(scopeId: string) {
    const data = this.active(scopeId)
    const { members, card } = this.check(data)
    const extra = members.filter(
      (m) => !data.snapshot.members.some((p) => p.principal === m.principal)
    )
    if (!extra.length) {
      return
    }
    const target = data.snapshot.autoRead
    if (target) {
      verifyTarget(target, card.root)
    }
    for (const m of extra) {
      data.snapshot.members.push(target ? { ...m, target } : m)
    }
    this.save(data)
  }

  private active(scopeId: string) {
    const data = this.read(scopeId)
    if (data.state !== 'active') {
      throw Error('群授权正在迁移')
    }
    return data
  }

  context(scopeId: string, principal: string) {
    const data = this.active(scopeId)
    const { members } = this.check(data)
    const member = data.snapshot.members.find((m) => m.principal === principal)
    if (!member || !members.some((m) => m.memberRef === member.memberRef)) {
      throw Error('未找到群成员')
    }
    return { entry: 'group' as const, scopeId, principal, grantRevision: member.grantRevision }
  }

  private select(ctx: TrustedContext, data: RecordV1) {
    const entry = data.snapshot.members.find((m) => m.principal === ctx.principal)
    if (ctx.entry !== 'group' || !entry || entry.grantRevision !== ctx.grantRevision) {
      throw Error('群授权已变更')
    }
    return entry
  }

  assign(ctx: TrustedContext, input: GroupTarget) {
    const data = this.active(ctx.scopeId)
    const entry = this.select(ctx, data)
    const { members, card } = this.check(data)
    if (!members.some((m) => m.memberRef === entry.memberRef)) {
      throw Error('成员身份已变更')
    }
    const target = groupTarget.parse(input)
    enforceLimit(target, card.limit)
    verifyTarget(target, card.root)
    if (!isDeepStrictEqual(entry.target, target)) {
      entry.target = target
      entry.grantRevision++
      this.save(data)
    }
    return { ...ctx, grantRevision: entry.grantRevision }
  }

  revoke(ctx: TrustedContext) {
    // 撤销不依赖旧目录、程序或运行账号仍然存在。
    const data = this.read(ctx.scopeId)
    const entry = this.select(ctx, data)
    delete entry.target
    entry.grantRevision++
    this.save(data)
  }

  grant(ctx: TrustedContext): GroupTarget {
    const data = this.active(ctx.scopeId)
    const entry = this.select(ctx, data)
    const { members, card } = this.check(data)
    if (!entry.target || !members.some((m) => m.memberRef === entry.memberRef)) {
      throw Error('群成员未授权或身份已变更')
    }
    enforceLimit(entry.target, card.limit)
    verifyTarget(entry.target, card.root)
    return entry.target
  }

  // 必须传入本次重新探测的注册表身份，不能传入保存时的副本。
  resolve(ctx: TrustedContext, current: CurrentInstance | undefined, request?: RunRequest) {
    const target = this.grant(ctx)
    if (
      !current ||
      !isDeepStrictEqual(target.agent, instance.parse(current)) ||
      (target.mode === 'local' && target.dshFingerprint !== current.dshFingerprint)
    ) {
      throw Error('助手实例或执行身份已变更')
    }
    if (request) {
      runRequest.parse(request)
    }
    if (
      request &&
      (request.agentRef !== target.agent.agentRef ||
        target.mode !== request.target ||
        (request.target === 'local' &&
          (target.mode !== 'local' || target.workspaceRef !== request.workspaceRef)))
    ) {
      throw Error('请求与群授权不匹配')
    }
    return target
  }
}
