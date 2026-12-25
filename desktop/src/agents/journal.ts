import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  runState,
  type Snapshot,
  type TrustedContext,
  type RunRequest,
  type AnalysisRequest,
} from './contracts'

export const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')
const actor = (ctx: TrustedContext) => [ctx.entry, ctx.scopeId, ctx.principal]
export const ownerKey = (ctx: TrustedContext) => digest([...actor(ctx), ctx.grantRevision])

const record = z.object({
  runId: z.uuid(),
  seq: z.number().int().positive(),
  state: runState,
  errorCode: z.string().nullable(),
  access: z.string(),
  owner: z.string(),
  body: z.string(),
})
type Row = z.infer<typeof record>
export function snapshot(row: Row): Snapshot {
  const { runId, state, seq, errorCode } = row
  return { runId, state, seq, ...(errorCode ? { errorCode } : {}) }
}

// 仅持久化键、授权与内容摘要、状态。审批正文、工具请求、目录、凭据和回复不进入运行库。
export class RunJournal {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
     CREATE TABLE IF NOT EXISTS agent_runs_v1 (
       origin TEXT PRIMARY KEY, runId TEXT NOT NULL UNIQUE, owner TEXT NOT NULL,
       access TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL,
       seq INTEGER NOT NULL, errorCode TEXT, handoff TEXT
     ) STRICT
   `)
  }
  // 仅在确认上一任运行宿主已经退出后由该宿主的启动流程调用，跨进程目录锁另行人工核实。
  recoverInterrupted() {
    return this.db
      .prepare(
        `UPDATE agent_runs_v1 SET state='unknown', seq=seq+1, errorCode='INTERRUPTED'
     WHERE state IN ('queued','starting','running','approval','stopping')`
      )
      .run().changes
  }
  claim(
    ctx: TrustedContext,
    req: RunRequest | AnalysisRequest,
    access: string,
    acceptNew = true,
    identity?: string
  ) {
    const original = digest([...actor(ctx), req.requestId])
    const review = digest([original, 'intent'])
    const intent = 'purpose' in req && req.purpose === 'intent'
    const origin = intent ? review : original
    const owner = ownerKey(ctx)
    const body = digest(req)
    const runId = randomUUID()
    // 同一私信可以先判别意图再正式处理。两次运行分别去重，只在首轮扣减一次旧配额。
    const handoff =
      identity && digest([owner, identity, req.text, 'imageRef' in req ? req.imageRef : null])
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const select = this.db.prepare('SELECT * FROM agent_runs_v1 WHERE origin=?')
      const existing = select.get(origin)
      if (existing) {
        const row = record.parse(existing)
        if (row.body !== body || row.owner !== owner || row.access !== access) {
          throw Error('原请求已登记，正文、授权或目标已变更')
        }
        this.db.exec('COMMIT')
        return { created: false, current: snapshot(row), reserve: false }
      }
      if (!acceptNew) {
        throw Error('队列已满，请人工处理')
      }
      const previous = ctx.entry === 'group' && select.get(intent ? original : review)
      if (
        previous &&
        (intent || !handoff || previous.state !== 'completed' || previous.handoff !== handoff)
      ) {
        throw Error('原消息未通过意图检查或执行内容已变化')
      }
      this.db
        .prepare(
          `INSERT INTO agent_runs_v1(origin,runId,owner,access,body,state,seq)
       VALUES(?,?,?,?,?,'queued',1)`
        )
        .run(origin, runId, owner, access, body)
      this.db.exec('COMMIT')
      return {
        created: true,
        current: { runId, state: 'queued' as const, seq: 1 },
        reserve: !previous,
        handoff: intent ? handoff : undefined,
      }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  lookup(ctx: TrustedContext, id: string) {
    const row = this.db
      .prepare('SELECT * FROM agent_runs_v1 WHERE runId=? AND owner=?')
      .get(id, ownerKey(ctx))
    if (!row) {
      throw Error('无权查看该任务')
    }
    return record.parse(row)
  }
  advance(previous: Snapshot, next: Snapshot, handoff?: string) {
    const result = this.db
      .prepare(
        `UPDATE agent_runs_v1 SET state=?,seq=?,errorCode=?,handoff=?
       WHERE runId=? AND seq=? AND state=?`
      )
      .run(
        next.state,
        next.seq,
        next.errorCode ?? null,
        handoff ?? null,
        previous.runId,
        previous.seq,
        previous.state
      )
    if (result.changes !== 1) {
      throw Error('运行记录已变更')
    }
  }
}
