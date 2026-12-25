import { safeStorage, app } from 'electron'
import { readFileSync, lstatSync, realpathSync } from 'node:fs'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { mcpGrant, storedMcpGrant, type McpGrant } from './agents/mcp-grant'
import { directoryAdvances } from './membership'
import {
  type Profile,
  type RoomCard,
  roomTitle,
  namesFor,
  type AutoInput,
  type GrantFailure,
  grantInput,
  groupPermits,
  groupAccess,
  legacyLimit,
  localGrant,
  savedRoom,
  taskID,
  peerID,
} from './protocol'

export class GrantError extends Error {
  constructor(readonly reason: GrantFailure) {
    super(reason)
  }
}
const schema = z.strictObject({
  version: z.literal(1),
  active: taskID.nullable(),
  rooms: z.array(
    z.strictObject({
      path: z.string(),
      workdir: z.string().optional(),
      room: savedRoom,
      muted: z.boolean().optional(),
      // 仅在本机保存工作区和工具。群内唯一的执行模式在签名名单中。
      settings: z
        .strictObject({
          revision: z.number().int().positive(),
          folder: z.string(),
          workFolder: z.string().optional(),
          // 历史服务名冲突时保留原记录，但不将它作为有效授权返回。
          mcp: storedMcpGrant.optional(),
          dshFingerprint: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        })
        .optional(),
      allow: z
        .strictObject({
          autoRead: z.boolean().optional(),
          folder: z.string(),
          devices: z.array(peerID).max(7),
          local: localGrant
            .extend({
              folder: z.string(),
              dshFingerprint: z
                .string()
                .regex(/^[a-f0-9]{64}$/)
                .optional(),
            })
            .optional(),
        })
        .optional(),
      seen: z
        .array(z.strictObject({ device: peerID, id: taskID, at: z.number() }))
        .max(1024)
        .optional(),
    })
  ),
})
type Store = z.infer<typeof schema>
// 一次性本地版本把旧任务和当前设置隔开，不能复用旧成员授权编号。
function nextRevision() {
  return randomBytes(6).readUIntBE(0, 6) + 1
}

// Playwright 的临时用户目录使用测试进程的随机密钥，避免访问用户钥匙串。
export function codec() {
  const key = !app.isPackaged && process.env.DESK_TEST_HOME && process.env.DESK_TEST_VAULT
  if (key && /^[a-f0-9]{64}$/.test(key)) {
    const secret = Buffer.from(key, 'hex')
    return {
      seal: (s: string) => {
        const iv = randomBytes(12)
        const c = createCipheriv('aes-256-gcm', secret, iv)
        const bytes = Buffer.concat([c.update(s, 'utf8'), c.final()])
        return Buffer.concat([iv, c.getAuthTag(), bytes])
      },
      open: (b: Buffer) => {
        const c = createDecipheriv('aes-256-gcm', secret, b.subarray(0, 12))
        c.setAuthTag(b.subarray(12, 28))
        return Buffer.concat([c.update(b.subarray(28)), c.final()]).toString('utf8')
      },
    }
  }
  if (!safeStorage.isEncryptionAvailable()) {
    throw Error('无法使用系统密钥存储')
  }
  return {
    seal: (s: string) => safeStorage.encryptString(s),
    open: (b: Buffer) => safeStorage.decryptString(b),
  }
}
export class Rooms {
  constructor(
    private file: string,
    private profile: () => Profile,
    private atomic: (file: string, text: string) => void,
    private defaultPath: (id: string) => string
  ) {}
  private read(): Store {
    const info = lstatSync(this.file, { throwIfNoEntry: false })
    if (!info) {
      return { version: 1, active: null, rooms: [] }
    }
    if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 * 1024) {
      throw Error('无法读取群组记录')
    }
    const raw = codec().open(Buffer.from(readFileSync(this.file, 'utf8'), 'base64'))
    return schema.parse(JSON.parse(raw))
  }
  private commit(s: Store) {
    const raw = codec()
      .seal(JSON.stringify(schema.parse(s)))
      .toString('base64')
    if (raw.length > 4 * 1024 * 1024) {
      throw Error('本机群组记录过大')
    }
    this.atomic(this.file, raw)
    return this.list(s)
  }
  list(s = this.read()): RoomCard[] {
    const self = this.profile().device
    return s.rooms.flatMap(({ room, path, workdir, allow, muted, settings }) => {
      const me = room.directory.entries.find((m) => m.device === self)
      if (!me || room.self !== self) {
        return []
      }
      const policy = groupAccess(room.directory)
      const personal = policy?.kind === 'personal'
      // 由签名名单生成收信范围，不持久化任何按成员设置的例外。
      const devices =
        policy && settings && policy.mode !== 'off'
          ? room.directory.entries
              .filter((e) => (personal ? e.device === self : e.device !== self))
              .map((e) => e.device)
          : []
      return [
        {
          id: room.id,
          project: room.project,
          title: roomTitle(room),
          root: path,
          name: namesFor(room).get(self)!,
          count: room.directory.entries.length,
          owner: !!room.ownerKey,
          limit: legacyLimit(room.directory),
          auto: !muted,
          selected: s.active === room.id,
          autoRead: allow?.autoRead ?? false,
          allowed: allow?.devices ?? [],
          workdir: allow?.local?.path ?? workdir,
          local: allow?.local
            ? {
                devices: allow.local.devices,
                path: allow.local.path,
                ...(allow.local.dsh ? { dsh: allow.local.dsh } : {}),
              }
            : undefined,
          ...(policy
            ? {
                personal,
                mode: policy.mode,
                revision: settings?.revision,
                allowed: devices,
                autoRead: policy.mode === 'read',
                local: undefined,
                harness: !!settings?.dshFingerprint,
                mcp: mcpGrant.safeParse(settings?.mcp).data,
              }
            : {}),
        },
      ]
    })
  }
  // 老群在收到群主的新版签名之前，仅允许手动聊天。
  groupCards(cards = this.list()) {
    return cards.map(({ limit, local, agentGrants, agentWaiting, ...card }) =>
      card.mode ? card : { ...card, mode: 'off' as const, allowed: [], autoRead: false }
    )
  }
  get(input: unknown, s = this.read()) {
    const id = taskID.parse(input)
    const found = s.rooms.find((r) => r.room.id === id)
    if (!found || !this.list(s).some((r) => r.id === id)) {
      throw Error('未找到本机群身份')
    }
    return found.room
  }
  save(input: unknown, switched?: (id: string) => boolean) {
    const { room, activate } = z
      .strictObject({ room: savedRoom, activate: z.boolean() })
      .parse(input)
    const self = this.profile().device
    if (room.self !== self || !room.directory.entries.some((e) => e.device === self)) {
      throw Error('本机群身份不匹配')
    }
    // 迁移状态仅由主进程读取。先核实再写 v1，不能先落盘旧授权再清空。
    const policy = groupAccess(room.directory)
    const managed = !!policy || switched?.(room.id)
    const s = this.read()
    const peers = room.directory.entries.map((e) => e.device).filter((device) => device !== self)
    const previous = s.rooms.find((r) => r.room.id === room.id)
    if (previous) {
      const old = this.get(room.id, s)
      if (
        old.project !== room.project ||
        old.seed !== room.seed ||
        old.signer !== room.signer ||
        old.privateKey !== room.privateKey ||
        old.ownerKey !== room.ownerKey ||
        (JSON.stringify(old.directory.policy) !== JSON.stringify(room.directory.policy) &&
          !directoryAdvances(old.directory, room.directory)) ||
        !old.directory.entries.every(
          (e, i) => JSON.stringify(e) === JSON.stringify(room.directory.entries[i])
        )
      ) {
        throw Error('群身份不能替换')
      }
      if (policy && (!previous.settings || old.directory.policy?.revision !== policy.revision)) {
        if (!previous.settings) {
          previous.settings = { folder: this.folder(previous.path), revision: 1 }
        }
        previous.settings.revision = nextRevision()
      }
      previous.room = room
      if (managed && previous.allow) {
        // 回退期间旧版可能另设了授权。保留目录偏好，不导入或保留旧名单。
        previous.workdir = previous.allow.local?.path ?? previous.workdir
        delete previous.allow
      } else if (previous.allow?.autoRead) {
        previous.allow.devices = peers
      }
    } else {
      if (!activate) {
        throw Error('该群组已被忘记')
      }
      // 网络传来的群标识不能决定本机目录，入群后由用户按群选择。
      const path = this.defaultPath(room.id)
      s.rooms.push({
        room,
        path,
        settings: policy ? { folder: this.folder(path), revision: nextRevision() } : undefined,
        allow: managed ? undefined : { autoRead: true, devices: peers, folder: this.folder(path) },
      })
    }
    if (activate) {
      s.active = previous?.muted ? null : room.id
    }
    return this.commit(s)
  }
  auto(input: unknown) {
    const { id, enabled } = z.strictObject({ id: taskID, enabled: z.boolean() }).parse(input)
    const s = this.read()
    this.get(id, s)
    s.rooms.find((e) => e.room.id === id)!.muted = !enabled
    return this.commit(s)
  }
  private folder(path: string) {
    const stat = lstatSync(path, { bigint: true })
    if (!stat.isDirectory() || realpathSync(path) !== path) {
      throw Error('工作目录变更，请重新选择')
    }
    return [stat.dev, stat.ino, stat.birthtimeNs].join('-')
  }
  workspace(id: string) {
    const card = this.list().find((r) => r.id === id)
    if (!card) {
      throw Error('未加入群聊')
    }
    const path = card.workdir ?? card.root
    this.folder(path)
    return { key: card.project, path }
  }
  setWorkspace(id: string, path: string, selected?: string, dshFingerprint?: string) {
    const s = this.read()
    const room = this.get(id, s)
    const row = s.rooms.find((r) => r.room.id === id)!
    if (
      !row.settings ||
      (dshFingerprint && groupAccess(room.directory)?.kind !== 'personal') ||
      (path !== selected && path !== row.workdir && path !== row.path)
    ) {
      throw new GrantError('project')
    }
    const folder = this.folder(path)
    const previous = row.workdir ? row.settings.workFolder : row.settings.folder
    if (path === (row.workdir ?? row.path) && folder !== previous && path !== selected) {
      throw new GrantError('project')
    }
    if (
      row.workdir === path &&
      folder === previous &&
      row.settings.dshFingerprint === dshFingerprint
    ) {
      return this.list(s)
    }
    row.settings.workFolder = folder
    row.workdir = path
    row.settings.dshFingerprint = dshFingerprint
    row.settings.revision = nextRevision()
    return this.commit(s)
  }
  setTools(id: string, revision: number, tools?: McpGrant) {
    const s = this.read()
    const room = this.get(id, s)
    const settings = s.rooms.find((r) => r.room.id === id)!.settings
    if (
      !settings ||
      settings.revision !== revision ||
      (tools && groupAccess(room.directory)?.mode !== 'read')
    ) {
      throw Error('群权限已变化，请刷新')
    }
    settings.mcp = tools ? mcpGrant.parse(tools) : undefined
    settings.revision = nextRevision()
    this.commit(s)
  }
  allow(input: unknown, selected?: string, dshFingerprint?: string) {
    const { id, devices, local, workdir, autoRead } = grantInput.parse(input)
    const s = this.read()
    const row = s.rooms.find((r) => r.room.id === id)
    if (!row || groupAccess(row.room.directory) || !this.list(s).some((c) => c.id === id)) {
      throw new GrantError('room')
    }
    if (
      !groupPermits(
        legacyLimit(row.room.directory),
        local?.devices.length ? 'local' : autoRead || devices.length ? 'groupRead' : 'off'
      )
    ) {
      throw new GrantError('limit')
    }
    if (
      (autoRead &&
        row.room.directory.entries.some(
          (e) => e.device !== row.room.self && !devices.includes(e.device)
        )) ||
      local?.devices.some((d) => !devices.includes(d)) ||
      (local?.dsh && (!dshFingerprint || local.dsh.some((d) => !local.devices.includes(d)))) ||
      devices.some(
        (d) => d === row.room.self || !row.room.directory.entries.some((e) => e.device === d)
      )
    ) {
      throw new GrantError('members')
    }
    try {
      // 工作目录偏好不代表执行授权。只读成员仍然只能分析原项目片段。
      const previous = row.allow?.local?.path ?? row.workdir
      const next = local?.path ?? workdir
      if (next && next !== selected && next !== row.path && next !== previous) {
        throw Error('请先选择工作目录')
      }
      if (workdir && !local && workdir !== previous) {
        this.folder(workdir)
      }
      row.workdir = local ? undefined : (workdir ?? previous)
      row.allow =
        devices.length || autoRead
          ? {
              autoRead,
              devices: [...new Set(devices)],
              folder: this.folder(row.path),
              local: local
                ? {
                    ...local,
                    folder: this.folder(local.path),
                    dshFingerprint: local.dsh ? dshFingerprint : undefined,
                  }
                : undefined,
            }
          : undefined
    } catch {
      throw new GrantError('project')
    }
    return this.commit(s)
  }
  taskBinding(
    room: string,
    project: string,
    device: string,
    source: 'legacy-auto' | 'legacy-manual' | 'legacy-sent'
  ) {
    const group = this.get(room)
    if (
      group.project !== project ||
      group.self === device ||
      !group.directory.entries.some((e) => e.device === device)
    ) {
      return
    }
    if (source === 'legacy-sent') {
      return group.self
    }
    if (source === 'legacy-manual') {
      const { path } = this.workspace(room)
      return JSON.stringify([group.self, path, this.folder(path)])
    }
    const grant = this.check({ room, project, device })
    return JSON.stringify([
      group.self,
      grant.root,
      this.folder(grant.root),
      grant.local,
      grant.dshFingerprint,
    ])
  }
  // 仅在新版授权已复核且已登记请求后调用。两个执行路径共用原有的消息限额。
  reserveAgent(roomId: string, device: string, id: string) {
    const s = this.read()
    const room = this.get(roomId, s)
    if (device === room.self || !room.directory.entries.some((e) => e.device === device)) {
      throw Error('未获本项目授权')
    }
    this.reserve(s, roomId, device, id)
  }
  private reserve(s: Store, roomId: string, device: string, id: string) {
    const row = s.rooms.find((r) => r.room.id === roomId)!
    const now = Date.now()
    const seen = row.seen ?? []
    if (seen.some((r) => r.id === id && r.device === device)) {
      throw Error('重复消息，未执行')
    }
    if (seen.filter((r) => r.at > now - 60000).length >= 8) {
      throw Error('自动处理过于频繁')
    }
    row.seen = [...seen.slice(-1023), { device, id, at: now }]
    this.commit(s)
  }
  check(
    request: Pick<AutoInput, 'room' | 'project' | 'device'> & Partial<AutoInput>,
    reserve = false,
    codexEnabled = true
  ) {
    const s = this.read()
    const room = this.get(request.room, s)
    const row = s.rooms.find((r) => r.room.id === room.id)!
    const access = groupAccess(room.directory)
    if (access) {
      const settings = row.settings
      const personal = access.kind === 'personal'
      const local = access.mode === 'local'
      const root = local && row.workdir ? row.workdir : row.path
      const folder = local && row.workdir ? settings?.workFolder : settings?.folder
      const dshFingerprint = local ? settings?.dshFingerprint : undefined
      if (
        !settings ||
        access.mode === 'off' ||
        request.project !== room.project ||
        (personal
          ? !room.ownerKey || room.directory.entries.length !== 1 || room.self !== request.device
          : local ||
            request.device === room.self ||
            !room.directory.entries.some((e) => e.device === request.device)) ||
        (request.agentRevision !== undefined && settings.revision !== request.agentRevision) ||
        folder !== this.folder(root) ||
        (!codexEnabled && !dshFingerprint)
      ) {
        throw Error('群权限或工作目录已变化')
      }
      if (reserve) {
        if (!request.id || request.agentRevision !== settings.revision) {
          throw Error('消息缺少群权限版本')
        }
        this.reserve(s, room.id, request.device, request.id)
      }
      return {
        root,
        local,
        dshFingerprint,
        revision: settings.revision,
        personal,
        mcp: local ? undefined : mcpGrant.safeParse(settings.mcp).data,
      }
    }
    if (
      request.project !== room.project ||
      request.device === room.self ||
      !room.directory.entries.some((e) => e.device === request.device) ||
      !row.allow?.devices.includes(request.device) ||
      row.allow.folder !== this.folder(row.path)
    ) {
      throw Error('未获本项目授权或目录已变化')
    }
    const work = row.allow.local
    const local = !!work?.devices.includes(request.device)
    if (!groupPermits(legacyLimit(room.directory), local ? 'local' : 'groupRead')) {
      throw Error('超出群主设置的权限上限')
    }
    if (local && work && work.folder !== this.folder(work.path)) {
      throw Error('本机工作目录已变更')
    }
    if (!codexEnabled && !work?.dsh?.includes(request.device)) {
      throw Error('Codex 自动执行未启用')
    }
    if (reserve) {
      if (!request.id) {
        throw Error('缺少消息编号')
      }
      this.reserve(s, room.id, request.device, request.id)
    }
    if (work?.dsh?.includes(request.device)) {
      if (!local || !work.dshFingerprint) {
        throw Error('DeepSeek Harness 需要重新授权')
      }
      return { root: work.path, local, dshFingerprint: work.dshFingerprint }
    }
    return { root: local && work ? work.path : row.path, local }
  }
  forget(input: unknown) {
    const s = this.read()
    const id = taskID.parse(input)
    if (!this.list(s).some((r) => r.id === id)) {
      throw Error('未找到群组')
    }
    s.rooms = s.rooms.filter((r) => r.room.id !== id)
    if (s.active === id) {
      s.active = null
    }
    return this.commit(s)
  }
}
