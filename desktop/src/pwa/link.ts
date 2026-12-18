import {
  createECDH,
  createHash,
  createHmac,
  createDecipheriv,
  createCipheriv,
  hkdfSync,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto'
import { z } from 'zod'
import {
  AccessLost,
  reference,
  MissingThread,
  type Catalog,
  type Scope,
  type Project,
} from '../mobile/catalog'
import { ExecutionFeed } from './execution-feed'
import { remoteRequest, type RemoteTasks } from './remote'
import {
  phoneDecision,
  pairingCode,
  type Invitation,
  phoneKind,
  type PhoneDevice as Device,
  type PhoneRequest as Pair,
} from './management'

const b64 = (size: number) => randomBytes(size).toString('base64')
const ref = z.string().regex(/^[a-f0-9]{64}$/)
const packet = z
  .object({
    key: z
      .string()
      .length(88)
      .regex(/^B[A-Za-z0-9+/]+=$/),
    iv: z
      .string()
      .length(16)
      .regex(/^[a-zA-Z0-9+/]+$/),
    box: z.string().min(28).max(35000),
  })
  .strict()
const readRequest = z
  .object({
    ts: z.number().int(),
    op: z.enum(['status', 'begin', 'confirm', 'unlink', 'snapshot', 'history']),
    kind: phoneKind.optional(),
    invite: pairingCode.optional(),
    project: ref.optional(),
    thread: ref.optional(),
    cursor: ref.optional(),
    code: pairingCode.optional(),
  })
  .strict()
const request = z.union([readRequest, remoteRequest])
type Request = z.infer<typeof request>
export type State = {
  scope: Scope
  secret: string
  mac: string
  gateway: string
  devices: Device[]
  // 旧版保留原地址作为已配对浏览器的路由标识，不再用于网络连接。
  ip?: string
  peer?: string
}
export type DshReader = Pick<Catalog, 'snapshot' | 'history'> & {
  list(): Promise<{ owner: string; projects: Project[] }>
}
function workspaces(projects: Project[]) {
  return projects.map((p) => ({
    fingerprint: p.fingerprint,
    name: p.name,
    directoryHint: p.roots.map((r) => r.split(/[\\/]/).slice(-2).join('/')).join(' · '),
  }))
}
function equalGrants(a: string[], b: string[]) {
  return a.length === b.length && a.every((id) => b.includes(id))
}
type Page = { id: string; project: string; thread: string; cursor: string; until: number }

export function newKeys() {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  return {
    mac: ecdh.getPrivateKey('base64'),
    gateway: b64(32),
    secret: randomBytes(32).toString('hex'),
  }
}

export class Link {
  readonly ecdh = createECDH('prime256v1')
  readonly publicKey: string
  private invitation?: Invitation
  private pairs = new Map<string, Pair>()
  private seen = new Map<string, number>()
  private pages = new Map<string, Page>()
  private busy = new Set<string>()
  constructor(
    private state: State,
    private save: (s: State) => void,
    private catalog: Pick<Catalog, 'list' | 'history' | 'snapshot'>,
    private tasks?: RemoteTasks,
    private dsh?: DshReader
  ) {
    this.ecdh.setPrivateKey(state.mac, 'base64')
    this.publicKey = this.ecdh.getPublicKey('base64', 'uncompressed')
  }

  // 邀请码、核对码独立生成，避免与待确认的核对码或刚换掉的邀请重复。
  private newCode() {
    let code: string
    do {
      code = String(randomInt(100_000_000)).padStart(8, '0')
    } while (
      code === this.invitation?.code ||
      [...this.pairs.values()].some((p) => p.code === code)
    )
    return code
  }

  // 只有本机管理套接字可创建邀请。原文不会出现在登记信息或网页请求 URL 中。
  invite(rotate = false): Invitation {
    if (!this.invitation || rotate || this.invitation.expires <= Date.now()) {
      this.invitation = {
        code: this.newCode(),
        expires: Date.now() + 300000,
        label: createHash('sha256').update(this.publicKey).digest('hex').slice(0, 6).toUpperCase(),
      }
    }
    return { ...this.invitation }
  }

  registration() {
    this.sweep()
    return {
      key: this.publicKey,
      gateway: this.state.gateway,
      devices: [...this.state.devices.map((d) => d.id), ...this.pairs.keys()],
      invite: this.invitation
        ? createHash('sha256').update(this.invitation.code).digest('hex')
        : null,
    }
  }

  private sweep() {
    const now = Date.now()
    this.tasks?.sweep()
    if (this.invitation && this.invitation.expires <= now) {
      this.invitation = undefined
    }
    for (const [k, v] of this.pairs) {
      if (v.expires <= now) {
        this.pairs.delete(k)
      }
    }
    for (const [k, v] of this.pages) {
      if (v.until <= now) {
        this.pages.delete(k)
      }
    }
    for (const [k, v] of this.seen) {
      if (v <= now) {
        this.seen.delete(k)
      }
    }
  }

  private set(devices: Device[]) {
    const next = { ...this.state, devices }
    this.save(next)
    for (const d of this.state.devices) {
      if (!devices.includes(d)) {
        this.tasks?.revoke(d.id)
        this.workspaces = undefined
        this.dshList = undefined
        for (const [key, page] of this.pages) {
          if (page.id === d.id) {
            this.pages.delete(key)
          }
        }
      }
    }
    this.state = next
  }

  private workspaces?: { until: number; projects: Project[] }

  private dshList?: { until: number; projects: Project[] }
  private async available() {
    const list = await this.catalog.list()
    if (list.owner !== this.state.scope.owner) {
      throw new AccessLost()
    }
    return list.projects.filter((p) => this.state.scope.projects.includes(p.fingerprint))
  }

  // 名称和目录提示只经本机管理通道传给桌面端。执行时不使用此缓存。
  async management() {
    const current = () => this.admin('list', '')
    if (!this.tasks || !this.state.devices.length) {
      return current()
    }
    if (!this.workspaces || this.workspaces.until < Date.now()) {
      try {
        this.workspaces = { projects: await this.available(), until: Date.now() + 15000 }
      } catch {
        this.workspaces = undefined
      }
    }
    if (this.dsh && (!this.dshList || this.dshList.until < Date.now())) {
      try {
        this.dshList = { projects: (await this.dsh.list()).projects, until: Date.now() + 15000 }
      } catch {
        this.dshList = undefined
      }
    }
    return {
      ...current(),
      workspaces: this.workspaces && workspaces(this.workspaces.projects),
      dshWorkspaces: this.dshList && workspaces(this.dshList.projects),
      dshStatus: !this.dsh ? 'unavailable' : this.dshList ? 'ready' : 'offline',
    }
  }

  private async grantDsh(
    decision: Extract<import('./management').PhoneDecision, { action: 'dsh' }>,
    connected: () => boolean
  ) {
    const device = this.state.devices.find((d) => d.id === decision.id)
    const { previous, next } = decision
    if (
      !this.tasks ||
      !device ||
      device.boundAt !== decision.boundAt ||
      !equalGrants(device.dsh?.read ?? [], previous.read) ||
      !equalGrants(device.dsh?.remote ?? [], previous.remote)
    ) {
      return { ok: false }
    }
    const additions = [
      ...next.read.filter((id) => !previous.read.includes(id)),
      ...next.remote.filter((id) => !previous.remote.includes(id)),
    ]
    // 重新核对当前账号、根目录和指纹。程序卸载或账号退出后仍允许撤销旧授权。
    if (additions.length) {
      const deadline = Date.now() + 9000
      const allowed = await this.dsh?.list()
      if (
        !allowed ||
        Date.now() >= deadline ||
        !additions.every((id) => allowed.projects.some((p) => p.fingerprint === id))
      ) {
        return { ok: false }
      }
    }
    if (!connected() || !this.state.devices.includes(device)) {
      return { ok: false }
    }
    this.set(
      this.state.devices.map((d) =>
        d === device ? { ...d, dsh: next.read.length ? next : undefined } : d
      )
    )
    return { ok: true }
  }

  private async grant(
    decision: Extract<import('./management').PhoneDecision, { action: 'remote' }>,
    connected: () => boolean
  ) {
    const device = this.state.devices.find((d) => d.id === decision.id)
    const previous = device?.remote ?? []
    if (
      !this.tasks ||
      !device ||
      device.boundAt !== decision.boundAt ||
      previous.length !== decision.previous.length ||
      previous.some((id) => !decision.previous.includes(id))
    ) {
      return { ok: false }
    }
    const additions = decision.remote.filter((id) => !previous.includes(id))
    if (additions.length) {
      const deadline = Date.now() + 9000
      const allowed = await this.available()
      if (!connected() || Date.now() >= deadline) {
        return { ok: false }
      }
      if (!additions.every((id) => allowed.some((p) => p.fingerprint === id))) {
        return { ok: false }
      }
    }
    if (!this.state.devices.includes(device)) {
      return { ok: false }
    }
    this.set(this.state.devices.map((d) => (d === device ? { ...d, remote: decision.remote } : d)))
    return { ok: true }
  }

  // 同步核对请求和决定，避免过期核对码被新请求复用，或撤销了同一浏览器的新绑定。
  review(input: unknown, connected = () => true) {
    this.sweep()
    const decision = phoneDecision.parse(input)
    if (decision.action === 'dsh') {
      return this.grantDsh(decision, connected)
    }
    if (decision.action === 'remote') {
      return this.grant(decision, connected)
    }
    if (decision.action === 'revoke') {
      const device = this.state.devices.find((d) => d.id === decision.id)
      if (!device || device.boundAt !== decision.boundAt) {
        return { ok: false }
      }
      this.set(this.state.devices.filter((d) => d !== device))
    } else {
      const pair = this.pairs.get(decision.id)
      if (!pair || decision.code !== pair.code || decision.expires !== pair.expires) {
        return { ok: false }
      }
      if (decision.action === 'approve') {
        pair.approved = true
      } else {
        this.pairs.delete(pair.id)
      }
    }
    return { ok: true }
  }

  admin(action: string, value: string) {
    this.sweep()
    if (action === 'list') {
      return {
        projects: this.state.scope.projects.length,
        pending: [...this.pairs.values()],
        devices: this.state.devices,
      }
    }
    if (action === 'revoke') {
      const devices = this.state.devices.filter((d) => d.id !== value)
      if (devices.length === this.state.devices.length) {
        return { error: '未找到设备' }
      }
      this.set(devices)
      return { ok: true }
    }
    const pair = [...this.pairs.values()].find((p) => p.code === value)
    if (!pair) {
      return { error: '核对码无效或已过期' }
    }
    if (action === 'approve') {
      pair.approved = true
    } else if (action === 'deny') {
      this.pairs.delete(pair.id)
    } else {
      return { error: '无效操作' }
    }
    return { ok: true }
  }

  // The gateway vouches for the WF identity. Only the paired browser can open a box.
  async receive(
    body: Buffer,
    tag: string,
    sessionKey: Buffer = Buffer.from(this.state.gateway, 'base64')
  ) {
    const expected = createHmac('sha256', sessionKey).update(body).digest()
    const signature = Buffer.from(tag, 'hex')
    if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) {
      throw Error()
    }
    const { account, wire, execute } = z
      .object({
        account: z.string().regex(/^[0-9]{1,24}$/),
        wire: packet,
        execute: z.literal(true).optional(),
      })
      .strict()
      .parse(JSON.parse(body.toString()))
    const pub = Buffer.from(wire.key, 'base64')
    if (pub[0] !== 4 || pub.length !== 65 || pub.toString('base64') !== wire.key) {
      throw Error()
    }
    const context = ['cowork/1', account, wire.key, this.publicKey].join('|')
    const key = Buffer.from(
      hkdfSync('sha256', this.ecdh.computeSecret(pub), Buffer.alloc(32), context, 32)
    )
    const box = Buffer.from(wire.box, 'base64')
    const dec = createDecipheriv('aes-256-gcm', key, Buffer.from(wire.iv, 'base64'))
    dec.setAAD(Buffer.from('request'))
    dec.setAuthTag(box.subarray(-16))
    const value = Buffer.concat([dec.update(box.subarray(0, -16)), dec.final()])
    const req = request.parse(JSON.parse(value.toString()))
    this.sweep()
    const id = createHash('sha256').update(context).digest('hex')
    const nonce = id + wire.iv
    if (Math.abs(Date.now() - req.ts) > 90000 || this.seen.has(nonce) || this.seen.size > 10000) {
      throw Error()
    }
    this.seen.set(nonce, req.ts + 91000)
    let result: unknown
    try {
      result = await this.run({ id, account }, req, execute === true)
    } catch (e) {
      result = {
        error:
          e instanceof AccessLost
            ? 'scope'
            : e instanceof MissingThread
              ? 'missing'
              : 'unavailable',
      }
    }
    const iv = randomBytes(12)
    const enc = createCipheriv('aes-256-gcm', key, iv)
    enc.setAAD(Buffer.from('reply|' + wire.iv))
    return {
      iv: iv.toString('base64'),
      box: Buffer.concat([
        enc.update(JSON.stringify(result)),
        enc.final(),
        enc.getAuthTag(),
      ]).toString('base64'),
    }
  }

  private async run(device: Device, req: Request, execute: boolean) {
    const { id } = device
    const { op } = req
    const bound = this.state.devices.find((d) => d.id === id)
    let pair = this.pairs.get(id)
    if (op === 'unlink') {
      this.pairs.delete(id)
      if (bound) {
        this.set(this.state.devices.filter((d) => d !== bound))
      }
      return { stage: 'new' }
    }
    const scope = this.state.scope
    if (!bound) {
      if (op === 'begin' && !pair) {
        if (!this.invitation || req.invite !== this.invitation.code) {
          return { error: 'invitation' }
        }
        if (this.pairs.size >= 20 || this.state.devices.length >= 8) {
          return { error: 'busy' }
        }
        pair = {
          ...device,
          kind: req.kind,
          code: this.newCode(),
          expires: Date.now() + 300000,
          approved: false,
        }
        this.invitation = undefined
        this.pairs.set(id, pair)
      }
      if (op === 'confirm' && pair?.approved && req.code === pair.code) {
        if (this.state.devices.length >= 8) {
          return { error: 'busy' }
        }
        this.set([...this.state.devices, { ...device, kind: pair.kind, boundAt: Date.now() }])
        this.pairs.delete(id)
        return { stage: 'bound' }
      }
      return pair
        ? {
            stage: pair.approved ? 'ready' : 'pending',
            code: pair.code,
            seconds: Math.ceil((pair.expires - Date.now()) / 1000),
            count: scope.projects.length,
          }
        : { stage: 'new' }
    }
    if (op === 'status' || op === 'begin' || op === 'confirm') {
      return { stage: 'bound' }
    }
    const changed = () =>
      this.state.devices.some((d) => d.id === id && d.boundAt === bound.boundAt)
        ? { error: 'busy' }
        : { stage: 'new' }
    const control = execute ? this.tasks : undefined
    const read = op === 'history' || op === 'snapshot'
    if (!read && !control) {
      return { error: 'denied' }
    }
    if (read && this.busy.has(id)) {
      return { error: 'busy' }
    }
    if (read) {
      this.busy.add(id)
    }
    try {
      let codex: Project[] = []
      let codexError: unknown
      try {
        codex = await this.available()
      } catch (e) {
        codexError = e
      }
      let dshProjects: Project[] = []
      let dshOwner: string | undefined
      if (this.dsh && bound.dsh?.read.length) {
        try {
          const list = await this.dsh.list()
          dshOwner = list.owner
          dshProjects = list.projects
            .filter((p) => bound.dsh!.read.includes(p.fingerprint))
            .map((p) => ({ ...p, provider: 'dsh' as const }))
        } catch {
          // DeepSeek 退出登录或升级时，仍可使用已授权的 Codex 项目。
        }
      }
      if (!this.state.devices.includes(bound)) {
        return changed()
      }
      const projects = [...codex, ...dshProjects]
      // 仅安装 DeepSeek 时，配对后尚无任何授权，手机只可同步空列表。
      const waiting =
        !scope.projects.length &&
        !bound.dsh?.read.length &&
        (op === 'snapshot' || op === 'activity')
      if (!projects.length && !waiting) {
        this.tasks?.revoke(id)
        throw codexError ?? new AccessLost()
      }
      const secret = createHmac('sha256', this.state.secret).update(id).digest('hex')
      const ctx = {
        device: bound,
        owner: scope.owner,
        dshOwner,
        secret,
        projects,
        current: () => this.state.devices.includes(bound),
      }
      if (
        req.op === 'activity' ||
        req.op === 'submit' ||
        req.op === 'steer' ||
        req.op === 'answer' ||
        req.op === 'stop'
      ) {
        if (req.op !== 'stop') {
          await control!.refresh(ctx)
        }
        if (!ctx.current()) {
          return changed()
        }
        const result = await control!.command(ctx, req)
        return ctx.current() ? result : changed()
      }
      const codexScope = { owner: scope.owner, projects: codex.map((p) => p.fingerprint) }
      const dshScope = { owner: dshOwner ?? '', projects: dshProjects.map((p) => p.fingerprint) }
      if (op === 'snapshot') {
        const data = codex.length
          ? await this.catalog.snapshot(codexScope, secret)
          : { projects: [], threads: [], partial: false }
        let partial =
          data.partial ||
          codex.length !== scope.projects.length ||
          dshProjects.length !== (bound.dsh?.read.length ?? 0)
        if (dshProjects.length && this.dsh) {
          try {
            const extra = await this.dsh.snapshot(dshScope, secret)
            data.projects.push(...extra.projects.map((p) => ({ ...p, provider: 'dsh' as const })))
            data.threads.push(...extra.threads.map((t) => ({ ...t, provider: 'dsh' as const })))
            partial ||= extra.partial
          } catch {
            if (!codex.length) {
              throw new AccessLost()
            }
            partial = true
            ctx.projects = codex
          }
        }
        await control?.refresh(ctx)
        if (!this.state.devices.includes(bound)) {
          return changed()
        }
        return { ...data, control: control?.state(ctx), partial }
      }
      const { thread, project, cursor } = req
      if (!thread || !project) {
        throw new MissingThread()
      }
      const page = cursor ? this.pages.get(cursor) : undefined
      if (
        cursor &&
        (!page || page.id !== id || page.project !== project || page.thread !== thread)
      ) {
        return { error: 'expired' }
      }
      const useDsh = dshProjects.some((p) => reference(secret, p.id) === project)
      if (!useDsh && !codex.length) {
        throw new MissingThread()
      }
      const reader = useDsh ? this.dsh! : this.catalog
      const data = await reader.history(
        useDsh ? dshScope : codexScope,
        secret,
        project,
        thread,
        page?.cursor,
        (items) => {
          const feed = new ExecutionFeed()
          for (const item of items) {
            feed.update(item, 'completed')
          }
          return feed.messages()
        }
      )
      if (!this.state.devices.includes(bound)) {
        return changed()
      }
      let next: string | null = null
      if (data.next) {
        if (this.pages.size >= 512) {
          this.pages.delete(this.pages.keys().next().value!)
        }
        next = randomBytes(32).toString('hex')
        this.pages.set(next, {
          id,
          thread,
          project,
          cursor: data.next,
          until: Date.now() + 1800000,
        })
      }
      return { turns: data.turns, next }
    } finally {
      if (read) {
        this.busy.delete(id)
      }
    }
  }
}
