import type { DatabaseSync } from 'node:sqlite'
import type { Cipher } from '../tasks/store'
import { z } from 'zod'
import {
  executionContext,
  ref,
  runState,
  type RunEvent,
  type Approval,
  type TrustedContext,
} from './contracts'
import type { ServiceOptions } from './service'
import type { ManagedRun, PendingApproval } from './management'
import { digest, ownerKey } from './journal'
import { active } from './runs'
import type { RemoteScope, RemoteStatus } from './a2a/client'

const meta = z.strictObject({
  runId: z.uuid(),
  ctx: executionContext,
  agentRef: ref,
  label: z.string(),
  source: z.string(),
  at: z.number(),
  remote: z.boolean(),
  identity: z.string(),
  requestId: ref,
  timing: z.object({ last: runState, durations: z.partialRecord(runState, z.number()) }).optional(),
})
type Meta = z.infer<typeof meta>
export function scopeOf(row: Meta): RemoteScope {
  return { agentRef: row.agentRef, ownerKey: ownerKey(row.ctx), identity: row.identity }
}
// 业务正文、审批摘要、回复不落入管理记录，远端原生标识由 A2A 客户端单独密封。
export class AgentLedger {
  readonly pending = new Map<string, PendingApproval>()
  private phases = new Map<
    string,
    {
      since: number
      last: RunEvent['state']
      durations: Partial<Record<RunEvent['state'], number>>
    }
  >()
  private answers = new Map<string, string>()
  constructor(
    private db: DatabaseSync,
    private vault: () => Cipher,
    private source: (ctx: TrustedContext) => string,
    private changed: (approval?: boolean) => void
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS agent_meta_v1(
      runId TEXT PRIMARY KEY, owner TEXT NOT NULL, message TEXT NOT NULL, body BLOB NOT NULL
   ) STRICT;
   CREATE INDEX IF NOT EXISTS agent_meta_owner ON agent_meta_v1(owner,message)`)
  }
  register: NonNullable<ServiceOptions['onRun']> = (ctx, req, access, initial) => {
    const { runId } = initial
    const data = meta.parse({
      runId,
      ctx,
      agentRef: access.agent.agentRef,
      label: access.agent.label,
      source: this.source(ctx),
      at: Date.now(),
      remote: access.mode === 'remoteText',
      identity: access.identity,
      requestId: req.requestId,
    })
    this.db
      .prepare('INSERT INTO agent_meta_v1 VALUES(?,?,?,?)')
      .run(runId, ownerKey(ctx), digest(req.requestId), this.vault().seal(JSON.stringify(data)))
    this.phases.set(runId, { since: data.at, last: initial.state, durations: {} })
  }
  lookup(id: string) {
    const row = this.db.prepare('SELECT * FROM agent_meta_v1 WHERE runId=?').get(id)
    if (!row) {
      throw Error('执行记录不存在')
    }
    const data = meta.parse(JSON.parse(this.vault().open(Buffer.from(row.body as Uint8Array))))
    if (
      data.runId !== id ||
      ownerKey(data.ctx) !== row.owner ||
      digest(data.requestId) !== row.message
    ) {
      throw Error('执行记录不匹配')
    }
    return data
  }
  byOwner(owner: string, message?: string) {
    const row = message
      ? this.db
          .prepare(
            'SELECT runId FROM agent_meta_v1 WHERE owner=? AND message=? ORDER BY rowid DESC LIMIT 1'
          )
          .get(owner, digest(message))
      : this.db
          .prepare('SELECT runId FROM agent_meta_v1 WHERE owner=? ORDER BY rowid DESC LIMIT 1')
          .get(owner)
    if (row) {
      const data = this.lookup(String(row.runId))
      if (owner === ownerKey(data.ctx) && (!message || data.requestId === message)) {
        return data
      }
    }
  }
  approval(id: string, ctx: TrustedContext, request: Approval) {
    const row = this.lookup(id)
    if (ctx.entry === 'phone' || ownerKey(ctx) !== ownerKey(row.ctx)) {
      throw Error('审批主体不匹配')
    }
    this.pending.set(id, {
      ...request,
      runId: id,
      agentRef: row.agentRef,
      label: row.label,
      source: row.source,
    })
    this.changed(true)
  }
  event(ctx: TrustedContext, event: RunEvent) {
    const stage = this.phases.get(event.runId)
    if (stage && stage.last !== event.state) {
      const now = Date.now()
      stage.durations[stage.last] =
        (stage.durations[stage.last] ?? 0) + Math.max(0, now - stage.since)
      if (active(event.state)) {
        stage.last = event.state
        stage.since = now
      } else {
        this.phases.delete(event.runId)
        try {
          const data = this.lookup(event.runId)
          data.timing = { last: stage.last, durations: stage.durations }
          this.db
            .prepare('UPDATE agent_meta_v1 SET body=? WHERE runId=?')
            .run(this.vault().seal(JSON.stringify(data)), event.runId)
        } catch {
          /* 耗时记录不可用时仍需完成回执。 */
        }
      }
    }
    if (event.state !== 'approval') {
      this.pending.delete(event.runId)
    }
    if (event.kind === 'result' && ctx.entry === 'local') {
      this.answer(event.runId, event.text)
    }
    if (!active(event.state)) {
      this.changed()
    }
  }
  answer(id: string, text: string) {
    this.answers.set(id, text)
    if (this.answers.size > 20) {
      this.answers.delete(this.answers.keys().next().value!)
    }
  }
  recent(status: (row: Meta) => RemoteStatus | undefined) {
    const items: ManagedRun[] = []
    const rows = this.db
      .prepare(
        `SELECT m.runId,r.state,r.errorCode FROM agent_meta_v1 m
    JOIN agent_runs_v1 r ON r.runId=m.runId ORDER BY m.rowid DESC LIMIT 80`
      )
      .all()
    for (const result of rows) {
      const runId = String(result.runId)
      const row = this.lookup(runId)
      let state = runState.parse(result.state)
      const remote = row.remote ? status(row) : undefined
      if (remote && !active(state) && remote.state !== 'working' && remote.state !== 'submitted') {
        state = remote.state
      }
      items.push({
        runId,
        entry: row.ctx.entry,
        agentRef: row.agentRef,
        label: row.label,
        source: row.source,
        at: row.at,
        ...(row.timing ? { timing: row.timing } : {}),
        state,
        error: result.errorCode ? String(result.errorCode) : undefined,
        answer: row.ctx.entry === 'local' ? this.answers.get(runId) : undefined,
        canCancel: row.ctx.entry !== 'phone' && (active(state) || !!remote?.canQuery),
        canQuery: row.ctx.entry !== 'phone' && !active(state) && !!remote?.canQuery,
        canSupplement: row.ctx.entry === 'local' && !!remote?.continuationRef,
      })
    }
    return items
  }
}
