import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  agentEnvelope,
  permissionFor,
  type PairedDevice,
  type PublishHandler,
  type PhoneBridge,
  type PhoneEnvelope,
  type AgentReply,
} from '../pwa/agent-bridge'
import type { Cipher } from '../tasks/store'
import { visible } from '../pwa/visible'
import type { RemoteStatus } from './a2a/client'
import type { AgentService, ExecutionContext, TrustedContext, LocalRequest } from './contracts'
import { digest } from './journal'
import { active } from './runs'
import type { Access, UnifiedAgentService } from './service'
import type {
  PhoneAgentJob,
  PhoneAgentPage,
  PhoneAgentSettings,
  PhoneGrant,
  PhoneTarget,
} from './phone-types'
export { phoneWorkspaces } from './phone-workspace'

type Remote = Extract<Access, { mode: 'remoteText' }>
type Target = { access: Exclude<Access, { mode: 'analysis' }>; info: PhoneTarget }
type HostOptions = {
  publish?: PublishHandler
  db(): DatabaseSync
  vault(): Cipher
  service(): AgentService & Pick<UnifiedAgentService, 'revoke'>
  targets(control?: boolean): Promise<readonly { access: Access; workspaceLabel?: string }[]>
  remoteStatus?(
    ctx: ExecutionContext,
    access: Remote,
    runId: string,
    action: 'status' | 'query' | 'cancel'
  ): Promise<RemoteStatus | undefined>
}
type Job = { runId: string; signature: string; shown: PhoneAgentJob; continuationRef?: string }
type Native = { threadId: string; turnId?: string }
// 只保留同一设备最近一次任务的本机句柄，不把原生会话号暴露给手机。
type Turn = {
  ticket: string
  identity: string
  revision: number
  previous?: { ticket: string; native: Native }
  completed?: Native
}
type Bound = {
  device: PairedDevice
  key: string
  epoch: string
  job?: Job
  turn?: Turn
  busy: boolean
}
const id = z.string().regex(/^[a-f0-9]{64}$/)
const grants = z
  .array(z.strictObject({ targetId: id, mode: z.enum(['view', 'execute']) }))
  .max(128)
  .refine((items) => new Set(items.map((item) => item.targetId)).size === items.length)
const update = z.strictObject({
  id,
  boundAt: z.number().int().positive(),
  revision: z.number().int().nonnegative(),
  grants,
})
const saved = z.strictObject({ key: id, revision: z.number().int().positive(), grants })
const pairKey = (device: PairedDevice) =>
  digest([device.id, device.account, device.boundAt, device.pairing])
const disabled = (): never => {
  throw Error('手机授权或配对已变化，请刷新后重试')
}

// 只由桌面主进程创建。地址、可执行文件和凭据均由本机已登记的目标解析。
export class PhoneAgents {
  private devices = new Map<string, Bound>()
  private generation?: symbol
  private ready = false
  private initialized?: DatabaseSync
  constructor(private options: HostOptions) {}

  private database() {
    const db = this.options.db()
    if (this.initialized !== db) {
      db.exec(
        'CREATE TABLE IF NOT EXISTS agent_phone_v1(pair TEXT PRIMARY KEY, revision INTEGER NOT NULL, body BLOB NOT NULL) STRICT;' +
          'CREATE TABLE IF NOT EXISTS agent_phone_last_v1(pair TEXT NOT NULL,target TEXT NOT NULL,body BLOB NOT NULL, PRIMARY KEY(pair,target)) STRICT'
      )
      this.initialized = db
    }
    return db
  }
  private grant(bound: Bound) {
    const row = this.database()
      .prepare('SELECT revision,body FROM agent_phone_v1 WHERE pair=?')
      .get(bound.key)
    if (!row) {
      return { revision: 0, grants: [] as PhoneGrant[] }
    }
    const data = saved.parse(
      JSON.parse(this.options.vault().open(Buffer.from(row.body as Uint8Array)))
    )
    if (data.key !== bound.key || data.revision !== row.revision) {
      return disabled()
    }
    return data
  }
  private async catalog(control = false) {
    const targets = new Map<string, Target>()
    for (const { access, workspaceLabel } of await this.options.targets(control)) {
      if (access.mode === 'analysis' || !access.identity || !access.allowed.includes('start')) {
        continue
      }
      const { agentRef, label } = access.agent
      const targetId = digest([
        agentRef,
        access.identity,
        access.mode,
        access.mode === 'local' ? access.workspaceRef : access.destination,
      ])
      const info: PhoneTarget = {
        targetId,
        agentRef,
        label,
        target: access.mode,
        ...(access.mode === 'local' ? { workspaceLabel } : { destination: access.destination }),
      }
      targets.set(targetId, { access, info })
    }
    return targets
  }
  async state(): Promise<PhoneAgentSettings> {
    const targets = await this.catalog()
    const devices = [...this.devices.values()].map((bound) => {
      const { id, boundAt, account, kind } = bound.device
      const { revision, grants } = this.grant(bound)
      return {
        id,
        boundAt,
        account,
        kind,
        revision,
        grants: grants.filter((item) => targets.has(item.targetId)),
      }
    })
    return { connected: this.ready, devices, targets: [...targets.values()].map((t) => t.info) }
  }
  async update(input: unknown) {
    const change = update.parse(input)
    const targets = await this.catalog()
    const bound = this.devices.get(change.id)
    if (
      !bound ||
      bound.device.boundAt !== change.boundAt ||
      this.grant(bound).revision !== change.revision
    ) {
      return disabled()
    }
    for (const item of change.grants) {
      const target = targets.get(item.targetId)
      if (!target || (target.access.mode === 'remoteText' && item.mode !== 'execute')) {
        return disabled()
      }
    }
    const revision = change.revision + 1
    const body = this.options
      .vault()
      .seal(JSON.stringify({ key: bound.key, revision, grants: change.grants }))
    const result = this.database()
      .prepare(
        'INSERT INTO agent_phone_v1 VALUES(?,?,?) ON CONFLICT(pair) DO UPDATE SET revision=excluded.revision, body=excluded.body WHERE revision=?'
      )
      .run(bound.key, revision, body, change.revision)
    if (result.changes !== 1) {
      return disabled()
    }
    this.invalidate(bound)
    const previous = this.database()
      .prepare('SELECT target FROM agent_phone_last_v1 WHERE pair=?')
      .all(bound.key)
    for (const row of previous) {
      if (!change.grants.some((g) => g.targetId === row.target)) {
        this.database()
          .prepare('DELETE FROM agent_phone_last_v1 WHERE pair=? AND target=?')
          .run(bound.key, row.target!)
      }
    }
    return this.state()
  }
  async authorize(ctx: TrustedContext, control = false): Promise<Access[]> {
    const bound = this.devices.get(ctx.principal)
    if (!bound || ctx.entry !== 'phone' || ctx.scopeId !== bound.key) {
      return []
    }
    const targets = await this.catalog(control)
    if (this.devices.get(ctx.principal) !== bound) {
      return []
    }
    const policy = this.grant(bound)
    if (ctx.grantRevision !== policy.revision) {
      return []
    }
    return policy.grants.flatMap((item) => {
      const target = targets.get(item.targetId)
      return item.mode === 'execute' && target ? [target.access] : []
    })
  }
  private turn(ctx: TrustedContext, req: LocalRequest, access: Access) {
    const bound = this.devices.get(ctx.principal)
    const turn = bound?.turn
    if (
      ctx.entry === 'phone' &&
      bound &&
      bound.key === ctx.scopeId &&
      turn &&
      turn.ticket === req.requestId &&
      turn.identity === access.identity &&
      turn.revision === ctx.grantRevision &&
      this.grant(bound).revision === ctx.grantRevision &&
      access.mode === 'local' &&
      access.workspaceRef === req.workspaceRef &&
      access.agent.agentRef === req.agentRef &&
      access.allowed.includes('resume') &&
      access.agent.features.includes('resume')
    ) {
      return turn
    }
  }
  session(ctx: TrustedContext, req: LocalRequest, access: Access) {
    const previous = this.turn(ctx, req, access)?.previous
    if (previous && previous.ticket === req.sessionRef) {
      return previous.native
    }
  }
  completed(ctx: TrustedContext, req: LocalRequest, access: Access, native: Native) {
    const turn = this.turn(ctx, req, access)
    if (turn && (!turn.previous || turn.previous.native.threadId === native.threadId)) {
      turn.completed = native
    }
  }
  private invalidate(bound: Bound) {
    bound.turn = undefined
    bound.job = undefined
    bound.epoch = randomUUID()
    this.options.service().revoke((ctx) => ctx.entry === 'phone' && ctx.scopeId === bound.key)
  }
  private sync(devices: PairedDevice[]) {
    const pairs = new Map(devices.map((device) => [device.id, device]))
    if (pairs.size !== devices.length) {
      return disabled()
    }
    for (const [id, bound] of this.devices) {
      const next = pairs.get(id)
      if (!next || pairKey(next) !== bound.key) {
        this.devices.delete(id)
        this.invalidate(bound)
      }
    }
    // 托管进程离线期间也可能通过独立服务解绑。每次完整同步均核对持久化记录，
    // 只清理已经消失的绑定，单纯与宿主失联不撤销仍有效的授权。
    const keys = JSON.stringify(devices.map(pairKey))
    const db = this.database()
    db.prepare('DELETE FROM agent_phone_v1 WHERE pair NOT IN (SELECT value FROM json_each(?))').run(
      keys
    )
    db.prepare(
      'DELETE FROM agent_phone_last_v1 WHERE pair NOT IN (SELECT value FROM json_each(?))'
    ).run(keys)
    for (const device of devices) {
      const same = this.devices.get(device.id)
      if (same) {
        same.device = device
      } else {
        this.devices.set(device.id, {
          device,
          key: pairKey(device),
          epoch: randomUUID(),
          busy: false,
        })
      }
    }
    this.ready = true
  }
  private async follow(ctx: ExecutionContext, job: Job, access: Target['access']) {
    const shown = job.shown
    try {
      for await (const e of this.options.service().events(ctx, job.runId, 0)) {
        shown.state = e.state
        shown.busy = e.errorCode === 'WORKSPACE_BUSY'
        shown.approval = undefined
        if (e.kind === 'approval') {
          const key = { approvalId: e.approvalId, expires: e.expires }
          shown.approval =
            e.action === 'outboundText'
              ? { ...key, action: e.action, destination: e.destination, text: e.text }
              : { ...key, action: e.action, summary: visible(e.summary, 8192) }
        } else if (e.kind === 'result') {
          shown.text = visible(e.text)
          if (
            access.mode === 'local' &&
            e.state === 'completed' &&
            this.devices.get(ctx.principal)?.job === job
          ) {
            const turn = this.devices.get(ctx.principal)?.turn
            if (turn?.completed && turn.ticket === shown.ticket) {
              shown.canResume = true
            }
            const body = this.options.vault().seal(
              JSON.stringify({
                pair: ctx.scopeId,
                target: shown.targetId,
                text: shown.text,
                at: Date.now(),
              })
            )
            this.database()
              .prepare('INSERT OR REPLACE INTO agent_phone_last_v1 VALUES(?,?,?)')
              .run(ctx.scopeId, shown.targetId, body)
          }
        } else if (e.kind === 'text') {
          shown.text = visible(shown.text + e.delta)
        }
      }
      if (
        access.mode === 'remoteText' &&
        ['unknown', 'inputRequired', 'authRequired'].includes(shown.state)
      ) {
        await this.status(ctx, job, access, 'status')
      }
    } catch {
      shown.approval = undefined
      shown.text = ''
      shown.state = 'unknown'
    }
  }
  private async status(
    ctx: ExecutionContext,
    job: Job,
    access: Remote,
    action: 'status' | 'query' | 'cancel'
  ) {
    const result = await this.options.remoteStatus?.(ctx, access, job.runId, action)
    if (result) {
      job.shown.state =
        result.state === 'submitted' || result.state === 'working' ? 'running' : result.state
      job.shown.canQuery = result.canQuery
      job.shown.canSupplement = !!result.continuationRef
      job.continuationRef = result.continuationRef
      if (result.text) {
        job.shown.text = visible(result.text)
      }
    }
  }
  private async command({
    device,
    request: req,
  }: Extract<PhoneEnvelope, { type: 'request' }>): Promise<AgentReply> {
    const bound = this.devices.get(device.id)
    if (!bound || bound.key !== pairKey(device)) {
      return { error: 'denied' }
    }
    if (bound.busy) {
      return { error: 'busy' }
    }
    bound.busy = true
    try {
      const epoch = bound.epoch
      const targets = await this.catalog()
      const live = () => this.devices.get(device.id) === bound && bound.epoch === epoch
      if (!live()) {
        return { error: 'expired' }
      }
      const { revision, grants } = this.grant(bound)
      const ctx: ExecutionContext = {
        entry: 'phone',
        principal: device.id,
        scopeId: bound.key,
        grantRevision: revision,
      }
      const current = bound.job
      const currentId = current?.shown.targetId
      // 停发时只保留原设备已提交任务的查询与取消。控制清单也会复核实例身份和当前授权。
      let control: Target | undefined
      if (currentId && current.shown.canQuery !== undefined && !targets.has(currentId)) {
        const target = (await this.catalog(true)).get(currentId)
        if (!live()) {
          return { error: 'expired' }
        }
        if (
          target?.access.mode === 'remoteText' &&
          grants.some((grant) => grant.targetId === currentId && grant.mode === 'execute')
        ) {
          control = target
        }
      }
      const items: PhoneAgentPage['items'] = []
      for (const grant of grants) {
        const target = targets.get(grant.targetId)
        if (target) {
          const { agentRef, ...info } = target.info
          items.push({ ...info, ...grant })
        }
      }
      const allowed = (id: string) =>
        items.some((item) => item.targetId === id && item.mode === 'execute')
      if (control) {
        const { agentRef, ...info } = control.info
        items.push({ ...info, mode: 'view' })
      } else if (current && !allowed(current.shown.targetId)) {
        this.invalidate(bound)
        return { error: 'expired' }
      }
      const snapshot = () => {
        const job = bound.job && structuredClone(bound.job.shown)
        if (control && job && job.targetId === currentId) {
          job.canSupplement = false
        }
        return { epoch, items, job }
      }
      const service = this.options.service()
      if (req.action !== 'list') {
        if (req.epoch !== epoch) {
          return { error: 'expired' }
        }
        if (req.action === 'view') {
          if (!items.some((item) => item.targetId === req.targetId && item.target === 'local')) {
            return { error: 'denied' }
          }
          const row = this.database()
            .prepare('SELECT body FROM agent_phone_last_v1 WHERE pair=? AND target=?')
            .get(bound.key, req.targetId)
          if (row) {
            const previous = z
              .strictObject({ pair: id, target: id, text: z.string(), at: z.number() })
              .parse(JSON.parse(this.options.vault().open(Buffer.from(row.body as Uint8Array))))
            if (previous.pair !== bound.key || previous.target !== req.targetId) {
              return { error: 'denied' }
            }
            return {
              ...snapshot(),
              last: { targetId: req.targetId, text: previous.text, at: previous.at },
            }
          }
        } else if (req.action === 'start') {
          const access = targets.get(req.targetId)?.access
          if (!allowed(req.targetId) || !access) {
            return { error: 'denied' }
          }
          const signature = digest([req.targetId, req.text, !!req.supplement, req.resumeTicket])
          if (current?.shown.ticket === req.ticket) {
            return signature === current.signature ? snapshot() : { error: 'expired' }
          }
          if (
            current &&
            (active(current.shown.state) || (current.shown.canQuery && !req.supplement))
          ) {
            return { error: 'busy' }
          }
          const continuationRef = req.supplement ? current?.continuationRef : undefined
          if (
            req.supplement &&
            (!continuationRef ||
              current?.shown.targetId !== req.targetId ||
              access.mode !== 'remoteText')
          ) {
            return { error: 'expired' }
          }
          const prior = bound.turn
          let previous: Turn['previous']
          if (req.resumeTicket) {
            if (
              req.supplement ||
              access.mode !== 'local' ||
              current?.shown.targetId !== req.targetId ||
              current.shown.state !== 'completed' ||
              !current.shown.canResume ||
              current.shown.ticket !== req.resumeTicket ||
              !prior?.completed ||
              prior.ticket !== req.resumeTicket ||
              prior.identity !== access.identity ||
              prior.revision !== revision
            ) {
              return { error: 'expired' }
            }
            previous = { ticket: prior.ticket, native: prior.completed }
          }
          const task = { requestId: req.ticket, agentRef: access.agent.agentRef, text: req.text }
          bound.turn =
            access.mode === 'local' && access.identity && access.allowed.includes('resume')
              ? { ticket: req.ticket, identity: access.identity, revision, previous }
              : undefined
          let result
          try {
            result = await service.run(
              ctx,
              access.mode === 'local'
                ? {
                    ...task,
                    target: 'local',
                    workspaceRef: access.workspaceRef,
                    ...(previous ? { sessionRef: previous.ticket } : {}),
                  }
                : { ...task, target: 'remoteText', continuationRef }
            )
          } catch (error) {
            if (live()) {
              bound.turn = prior
            }
            throw error
          }
          if (!live()) {
            return { error: 'expired' }
          }
          const shown = {
            ticket: req.ticket,
            targetId: req.targetId,
            state: result.state,
            text: '',
          }
          bound.job = { runId: result.runId, shown, signature }
          void this.follow(ctx, bound.job, access)
        } else {
          if (!current || current.shown.ticket !== req.ticket) {
            return { error: 'expired' }
          }
          const access = (control ?? targets.get(current.shown.targetId)!).access
          if (req.action === 'decide') {
            if (control || current.shown.approval?.approvalId !== req.approvalId) {
              return { error: 'expired' }
            }
            await service.decide(
              ctx,
              current.runId,
              req.approvalId,
              req.allow ? 'allowOnce' : 'deny'
            )
          } else if (current.shown.canQuery && access.mode === 'remoteText') {
            await this.status(ctx, current, access, req.action)
          } else if (req.action === 'cancel' && active(current.shown.state)) {
            await service.cancel(ctx, current.runId)
          } else {
            return { error: 'expired' }
          }
        }
      }
      if (!live()) {
        return { error: 'expired' }
      }
      return snapshot()
    } finally {
      bound.busy = false
    }
  }
  host(): PhoneBridge {
    this.close()
    const generation = Symbol()
    this.generation = generation
    return {
      handle: async (input) => {
        if (this.generation !== generation) {
          return { error: 'unavailable' }
        }
        try {
          const message = agentEnvelope.parse(input)
          if (message.type === 'sync') {
            this.sync(message.devices)
            return { epoch: '', items: [] }
          }
          if (message.type === 'announce') {
            const { device, request } = message
            const scope = permissionFor(device, request)
            const live = () => {
              const pair = this.devices.get(device.id)
              return (
                this.generation === generation &&
                !!scope &&
                !!device.pairing &&
                pair?.key === pairKey(device) &&
                permissionFor(pair.device, request) === scope &&
                pair.device.dispatching === device.dispatching &&
                pair.device.posting === device.posting
              )
            }
            if (!live() || !this.options.publish) {
              return { error: 'denied' }
            }
            return await this.options.publish(scope!, request, live, device)
          }
          return await this.command(message)
        } catch {
          return { error: 'denied' }
        }
      },
      close: () => {
        if (this.generation === generation) {
          this.close()
        }
      },
    }
  }
  attach(child: ChildProcess) {
    const bridge = this.host()
    child.on('message', (raw: { phoneAgentRequest?: string; message?: PhoneEnvelope }) => {
      const id = raw?.phoneAgentRequest
      if (!id || !z.uuid().safeParse(id).success || !raw.message) {
        return
      }
      void bridge.handle(raw.message).then((reply) => {
        if (child.connected) {
          child.send({ phoneAgentReply: id, reply }, () => {})
        }
      })
    })
    child.once('disconnect', bridge.close)
    child.once('exit', bridge.close)
    child.once('error', bridge.close)
  }
  close() {
    this.ready = false
    this.generation = undefined
    const bound = [...this.devices.values()]
    this.devices.clear()
    for (const item of bound) {
      this.invalidate(item)
    }
  }
}
