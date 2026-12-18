import { randomUUID } from 'node:crypto'
import {
  canMove,
  check,
  localId,
  messageSchema,
  opaqueId,
  terminal,
  textBody,
  transitions,
  type Context,
  type Message,
  type Scope,
  type State,
  type Task,
  type TaskEvent,
  type Outcome,
} from './model'
import { TaskStore } from './store'

type EndState = Exclude<State, 'SUBMITTED' | 'WORKING' | 'CANCELED'>
type Filter = {
  contextId?: string
  workItemId?: string
  state?: State
  after?: number
  includeArtifacts?: boolean
  limit?: number
  cursor?: string
}
type Submission = { task: Task; created: boolean }
type Inbound = { directText?: string; available: boolean }
export class TaskRuleError extends Error {
  constructor(
    message: string,
    readonly kind: 'missing' | 'closed' | 'busy' | 'invalid' = 'invalid'
  ) {
    super(message)
  }
}
function requireInput(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new TaskRuleError(message)
  }
}

export class TaskService {
  readonly scope: string
  constructor(
    private store: TaskStore,
    profile: Scope,
    private authorized: () => boolean
  ) {
    check(authorized(), '没有任务权限')
    this.scope = store.profile(profile)
  }
  private guard() {
    check(
      this.authorized() &&
        this.store.db.prepare('SELECT 1 FROM cw_profiles WHERE scope=?').get(this.scope),
      '没有任务权限'
    )
  }
  get(id: string, includeArtifacts = true) {
    this.guard()
    const task = this.store.get(this.scope, localId.parse(id), includeArtifacts)
    if (!task) {
      throw new TaskRuleError('任务不存在', 'missing')
    }
    return task
  }
  context(id: string): Context {
    this.guard()
    const row = this.store.db
      .prepare('SELECT body FROM cw_contexts WHERE scope=? AND id=?')
      .get(this.scope, localId.parse(id))
    requireInput(row, '上下文不存在')
    return this.store.open<Context>('cw_contexts', this.scope, id, row.body)
  }
  operation(messageId: string) {
    this.guard()
    return this.store.operation(this.scope, opaqueId.parse(messageId))
  }
  preview(id: string, length: number) {
    this.guard()
    requireInput(Number.isSafeInteger(length) && length >= 0, '预览长度无效')
    const { scope, store } = this
    const row = store.db
      .prepare('SELECT id,body FROM cw_messages WHERE scope=? AND task=? ORDER BY revision LIMIT 1')
      .get(scope, localId.parse(id))
    if (!row) {
      throw new TaskRuleError('任务不存在', 'missing')
    }
    return store.open<Message>('cw_messages', scope, String(row.id), row.body).text.slice(0, length)
  }
  history(id: string, includeArtifacts = true) {
    const task = this.get(id, includeArtifacts)
    const { scope, store } = this
    const messages = store.db
      .prepare('SELECT id,body FROM cw_messages WHERE scope=? AND task=? ORDER BY revision')
      .all(scope, id)
      .map((r) => store.open<Message>('cw_messages', scope, String(r.id), r.body))
    const events = store.db
      .prepare('SELECT seq,body FROM cw_events WHERE scope=? AND task=? ORDER BY seq')
      .all(scope, id)
      .map((r) => store.open<TaskEvent>('cw_events', scope, id + '/' + r.seq, r.body))
    return { task, messages, events }
  }
  list({ contextId, workItemId, state, after, includeArtifacts, limit = 25, cursor }: Filter = {}) {
    this.guard()
    requireInput(Number.isInteger(limit) && limit >= 1 && limit <= 100, '分页大小无效')
    const { store, scope } = this
    const params: (number | string)[] = [scope]
    let query = ' FROM cw_tasks WHERE scope=?'
    if (contextId !== undefined) {
      query += ' AND context=?'
      params.push(opaqueId.parse(contextId))
    }
    if (workItemId !== undefined) {
      query += ' AND work_item=?'
      params.push(localId.parse(workItemId))
    }
    if (state !== undefined) {
      requireInput(Object.hasOwn(transitions, state), '任务状态无效')
      query += ' AND state=?'
      params.push(state)
    }
    if (after !== undefined) {
      requireInput(Number.isSafeInteger(after), '时间无效')
      query += ' AND updated>=?'
      params.push(after)
    }
    const total = Number(store.db.prepare('SELECT count(*) AS n' + query).get(...params)?.n)
    const sign = (pos: string) =>
      store.hash(
        'page',
        scope,
        contextId,
        workItemId,
        state,
        pos,
        ...(after === undefined ? [] : [after])
      )
    if (cursor !== undefined) {
      requireInput(typeof cursor === 'string' && cursor.length <= 200, '无效游标')
      const [time, id, signature, ...rest] = cursor.split('.')
      requireInput(!rest.length && signature === sign(time + '.' + id), '无效游标')
      query += ' AND (updated,id)<(?,?)'
      params.push(Number(time), id)
    }
    const rows = store.db
      .prepare('SELECT *' + query + ' ORDER BY updated DESC,id DESC LIMIT ?')
      .all(...params, limit + 1)
    const items = rows.slice(0, limit).map((r) => store.task(scope, r, includeArtifacts))
    const last = items.at(-1)
    const pos = last?.updatedAt + '.' + last?.id
    return { items, total, cursor: rows.length > limit ? pos + '.' + sign(pos) : undefined }
  }
  private ensureContext(id?: string) {
    if (id) {
      return this.context(id).id
    }
    const { scope, store } = this
    const value: Context = { id: randomUUID(), createdAt: Date.now() }
    store.db
      .prepare('INSERT INTO cw_contexts VALUES(?,?,?)')
      .run(scope, value.id, store.seal('cw_contexts', scope, value.id, value))
    return value.id
  }
  submit(input: Message): Submission
  submit(
    input: Message,
    inbound: Inbound
  ): Submission | { direct: { messageId: string; contextId: string; text: string } }
  submit(input: Message, inbound?: Inbound) {
    const m = messageSchema.parse(input)
    const { scope, store } = this
    const digest = store.hash('request', m)
    return store.atomic(() => {
      this.guard()
      // 必须先查重。已提交过的补充在任务结束后重发，仍返回该任务最新状态。
      const prior = store.db
        .prepare('SELECT task,digest FROM cw_messages WHERE scope=? AND id=?')
        .get(scope, store.hash('message', scope, m.messageId))
      if (prior) {
        requireInput(prior.digest === digest, '相同消息编号对应不同请求')
        return { task: this.get(String(prior.task)), created: false }
      }
      if (inbound) {
        // 直接答复也占用消息编号。答复与请求摘要保存在加密操作中，不创建空任务。
        const reply = this.operation(m.messageId)?.reply
        if (reply) {
          requireInput(reply.digest === digest, '相同消息编号对应不同请求')
          return { direct: reply.message }
        }
        if (inbound.directText && !m.taskId && !m.referenceTaskIds?.length) {
          const direct = {
            messageId: randomUUID(),
            contextId: this.ensureContext(m.contextId),
            text: inbound.directText,
          }
          store.delivery(scope, m.messageId, 'replied', undefined, { digest, message: direct })
          return { direct }
        }
        if (!inbound.available) {
          throw new TaskRuleError('队列已满', 'busy')
        }
      }
      let task: Task
      if (m.taskId) {
        const old = this.get(m.taskId)
        if (terminal(old.state)) {
          throw new TaskRuleError('任务已结束', 'closed')
        }
        // 外部协议没有 revision。由当前事务读取并在 save 中校验，不将派生版本写入请求摘要。
        requireInput(
          old.state === 'INPUT_REQUIRED' &&
            (inbound ? m.revision === undefined : m.revision === old.revision),
          '任务不在本轮等待补充'
        )
        requireInput(
          !m.referenceTaskIds && (!m.contextId || m.contextId === old.contextId),
          '上下文不匹配'
        )
        task = this.move(old, 'WORKING', { messageId: m.messageId, runId: randomUUID() })
      } else {
        check(m.revision === undefined)
        const now = Date.now()
        const contextId = this.ensureContext(m.contextId)
        const refs = (m.referenceTaskIds ?? []).map((ref) => this.get(ref))
        requireInput(
          refs.every((t) => t.contextId === contextId),
          '引用与上下文不匹配'
        )
        const parent = refs[0]
        const workItemId =
          parent && refs.every((t) => t.workItemId === parent.workItemId)
            ? parent.workItemId
            : randomUUID()
        task = {
          id: randomUUID(),
          contextId,
          workItemId,
          messageId: m.messageId,
          state: 'SUBMITTED',
          revision: 1,
          updatedAt: now,
          ...(m.referenceTaskIds ? { referenceTaskIds: m.referenceTaskIds } : {}),
        }
        store.save(scope, task)
      }
      store.record(scope, task, m, digest)
      return { task, created: true }
    })
  }
  private move(old: Task, state: State, patch: Partial<Task>): Task {
    check(canMove(old.state, state))
    const { statusText, outcome, cancelRequested, ...prior } = old
    const next: Task = {
      ...prior,
      state,
      revision: old.revision + 1,
      updatedAt: Date.now(),
      ...patch,
    }
    if (next.outcome === undefined) {
      delete next.outcome
    }
    this.store.save(this.scope, next)
    return next
  }
  claim(id: string, revision: number) {
    return this.store.atomic(() => {
      const old = this.get(id)
      check(
        old.revision === revision && (old.state === 'SUBMITTED' || old.state === 'AUTH_REQUIRED')
      )
      return this.move(old, 'WORKING', { runId: randomUUID() })
    })
  }
  // 使用领取时的快照作为执行凭据。取消申请与完成竞争时，同一代的首个终态胜出。
  finish(lease: Task, state: EndState, text: string, outcome?: Outcome) {
    textBody.parse(text)
    if (outcome !== undefined) {
      check(
        (state === 'COMPLETED' && outcome === 'completed') ||
          (state === 'INPUT_REQUIRED' && outcome === 'clarify') ||
          (state === 'FAILED' && (outcome === 'blocked' || outcome === 'failed')),
        '执行结果与状态不一致'
      )
    }
    return this.store.atomic(() => {
      const current = this.get(lease.id)
      check(current.runId === lease.runId && current.messageId === lease.messageId)
      const done = state === 'COMPLETED'
      if (
        current.state === state &&
        current.outcome === outcome &&
        (done ? current.artifact?.text : current.statusText) === text
      ) {
        return current
      }
      check(
        current.revision === lease.revision ||
          (current.cancelRequested && current.revision === lease.revision + 1)
      )
      check(!current.cancelRequested || terminal(state))
      const next = this.move(
        current,
        state,
        done ? { outcome, artifact: { id: randomUUID(), text } } : { outcome, statusText: text }
      )
      this.store.delivery(this.scope, current.messageId, 'returning', current.id)
      return next
    })
  }
  confirmDelivery(messageId: string) {
    return this.store.atomic(() => {
      const op = this.operation(messageId)
      check(op && (op.delivery === 'returning' || op.delivery === 'confirmed'))
      return this.store.delivery(this.scope, messageId, 'confirmed', op.taskId)
    })
  }
  interrupt(id: string, runId: string) {
    return this.store.atomic(() => {
      const task = this.get(id)
      check(task.state === 'WORKING' && task.runId === localId.parse(runId))
      return this.move(task, 'FAILED', { statusText: '执行中断，结果待人工核实' })
    })
  }
  requestCancel(id: string, revision: number) {
    return this.store.atomic(() => {
      const old = this.get(id)
      check(!terminal(old.state) && old.revision === revision)
      if (old.state !== 'WORKING') {
        return this.move(old, 'CANCELED', {})
      }
      if (old.cancelRequested) {
        return old
      }
      const pending = {
        ...old,
        cancelRequested: true,
        revision: old.revision + 1,
        updatedAt: Date.now(),
      }
      this.store.save(this.scope, pending)
      return pending
    })
  }
  // 执行器停止调用在提交取消意图后进行，等待期间不占用数据库事务。
  async cancel(id: string, revision: number, stop: (runId: string) => Promise<boolean>) {
    const pending = this.requestCancel(id, revision)
    if (!pending.cancelRequested || !pending.runId) {
      return pending
    }
    const confirmed = await stop(pending.runId)
    return this.store.atomic(() => {
      const current = this.get(id)
      if (terminal(current.state) || !confirmed) {
        return current
      }
      return this.confirmStopped(id, pending.runId!)
    })
  }
  confirmStopped(id: string, runId: string) {
    return this.store.atomic(() => {
      const old = this.get(id)
      check(old.state === 'WORKING' && old.cancelRequested && old.runId === localId.parse(runId))
      return this.move(old, 'CANCELED', {})
    })
  }
  // 仅在独占启动阶段调用。本地已领取而未落盘的工作不能自动再执行。
  recover() {
    return this.store.atomic(() => {
      this.guard()
      const interrupted = this.store.db
        .prepare("SELECT id FROM cw_tasks WHERE scope=? AND state='WORKING'")
        .all(this.scope)
      for (const row of interrupted) {
        const task = this.get(String(row.id))
        this.interrupt(task.id, task.runId!)
      }
      return interrupted.length
    })
  }
}
