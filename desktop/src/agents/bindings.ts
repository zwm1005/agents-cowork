import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { History } from '../history'
import { peerID, taskID, type ResumeTarget } from '../protocol'
import type { Cipher } from '../tasks/store'
import { executionContext, ref, type TrustedContext } from './contracts'
import { groupTarget, type GroupTarget } from './policy'

const nativeId = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[^\p{C}]+$/u)
const resume = z.strictObject({ threadId: nativeId, turnId: nativeId })
const binding = z.strictObject({
  version: z.literal(1),
  owner: z.string(),
  sessionRef: z.uuid(),
  messageId: ref,
  first: ref,
  parentRef: z.uuid().optional(),
  native: z.strictObject({ threadId: nativeId, turnId: nativeId.optional() }).optional(),
})
type Binding = z.infer<typeof binding>
type LocalTarget = Exclude<GroupTarget, { mode: 'remoteText' }>

function hash(...parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function scope(ctx: TrustedContext, input: GroupTarget) {
  const current = executionContext.parse(ctx)
  const target = groupTarget.parse(input)
  if (target.mode === 'remoteText' || (target.mode === 'groupRead' && current.entry !== 'group')) {
    throw Error('该入口不能绑定本机会话')
  }
  const actor = hash(current.entry, current.scopeId, current.principal)
  return { actor, owner: hash(actor, current.grantRevision, target), target }
}

const old = { device: peerID, root: z.string().min(1) }
const legacy = z.union([
  resume.extend(old),
  z.strictObject({
    ...old,
    first: taskID,
    local: z.boolean(),
    dshFingerprint: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    resume: resume.optional(),
  }),
])

// 旧库没有账号与程序身份。必须另有证据确认原身份和末轮，仅靠路径和线程号不能导入。
export function verifiedLegacyBinding(
  history: Pick<History, 'get' | 'binding'>,
  ctx: TrustedContext,
  target: LocalTarget,
  project: string,
  messageId: string,
  verify: (original: { messageId: string; first: string; native?: ResumeTarget }) => boolean
) {
  if (ctx.entry !== 'group' || ctx.grantRevision !== 1 || target.agent.source !== 'desktop') {
    return
  }
  const item = history.get(ctx.scopeId, messageId)
  const parsed = legacy.safeParse(history.binding(ctx.scopeId, messageId))
  if (
    !parsed.success ||
    !item ||
    item.type !== 'task' ||
    item.id !== messageId ||
    item.peer !== ctx.principal ||
    item.mine ||
    item.sample ||
    item.cancelled ||
    item.project !== project ||
    !item.result
  ) {
    return
  }
  const b = parsed.data
  const local = 'local' in b ? b.local : true
  const dsh = 'local' in b ? b.dshFingerprint : undefined
  const native = 'local' in b ? b.resume : { threadId: b.threadId, turnId: b.turnId }
  if (
    b.device !== ctx.principal ||
    b.root !== target.root ||
    local !== (target.mode === 'local') ||
    (dsh ? 'dsh' : 'codex') !== target.agent.kind ||
    dsh !== (target.mode === 'local' ? target.dshFingerprint : undefined) ||
    item.threadId !== native?.threadId ||
    (native && (!local || dsh))
  ) {
    return
  }
  const original = { messageId, first: 'first' in b ? b.first : messageId, native }
  if (verify(original) === true) {
    return original
  }
}

// 只接收主进程已核实的当前 ctx 和 target。外部只持有随机引用，不接收原生线程号。
// 与旧消息库分开保存，不复制消息、图片或结果。失效后保留消息摘要，阻止旧消息被再次绑定。
export class SessionBindings {
  constructor(
    private db: DatabaseSync,
    private vault: () => Cipher
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_sessions(
        ref TEXT PRIMARY KEY, actor TEXT NOT NULL, message TEXT NOT NULL UNIQUE, body BLOB
      );
      CREATE INDEX IF NOT EXISTS agent_sessions_actor ON agent_sessions(actor);
    `)
  }

  bind(
    ctx: TrustedContext,
    input: GroupTarget,
    messageId: string,
    native?: Binding['native'],
    parentRef?: string
  ) {
    const { actor, owner, target } = scope(ctx, input)
    if (
      native &&
      (target.mode === 'groupRead' || (ctx.entry === 'group' && target.agent.kind === 'dsh'))
    ) {
      throw Error('群只读或 DeepSeek 私信不能续接原生会话')
    }
    const parent = parentRef === undefined ? undefined : this.lookup(ctx, target, parentRef)
    if (parentRef !== undefined && !parent) {
      throw Error('原会话绑定已失效')
    }
    if (parent?.native && parent.native.threadId !== native?.threadId) {
      throw Error('原生会话已变更')
    }
    const data = binding.parse({
      version: 1,
      owner,
      sessionRef: randomUUID(),
      messageId,
      first: parent?.first ?? messageId,
      parentRef,
      native,
    })
    this.db
      .prepare('INSERT INTO agent_sessions VALUES(?,?,?,?)')
      .run(
        data.sessionRef,
        actor,
        hash(actor, data.messageId),
        this.vault().seal(JSON.stringify(data))
      )
    return data.sessionRef
  }

  lookup(ctx: TrustedContext, target: GroupTarget, sessionRef: string) {
    const { actor, owner } = scope(ctx, target)
    const row = this.db
      .prepare('SELECT message,body FROM agent_sessions WHERE actor=? AND ref=?')
      .get(actor, sessionRef)
    if (!row?.body) {
      return
    }
    const data = binding.parse(JSON.parse(this.vault().open(Buffer.from(row.body as Uint8Array))))
    if (
      data.owner !== owner ||
      data.sessionRef !== sessionRef ||
      hash(actor, data.messageId) !== row.message
    ) {
      return
    }
    return {
      sessionRef,
      messageId: data.messageId,
      first: data.first,
      parentRef: data.parentRef,
      native: data.native,
    }
  }

  byMessage(ctx: TrustedContext, target: GroupTarget, messageId: string) {
    const { actor } = scope(ctx, target)
    const row = this.db
      .prepare('SELECT ref FROM agent_sessions WHERE message=?')
      .get(hash(actor, messageId))
    if (row) {
      const result = this.lookup(ctx, target, String(row.ref))
      return result?.messageId === messageId ? result : undefined
    }
  }

  invalidate(ctx: TrustedContext) {
    const { entry, scopeId, principal } = executionContext.parse(ctx)
    this.db
      .prepare('UPDATE agent_sessions SET body=NULL WHERE actor=?')
      .run(hash(entry, scopeId, principal))
  }
}
