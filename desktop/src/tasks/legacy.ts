import type { DatabaseSync } from 'node:sqlite'
import type { Item } from '../protocol'
import { modelQuestion } from '../question'
import { TaskStore, type Cipher } from './store'
import { TaskService } from './service'
import { type Scope, type Observation, type Operation, terminal, check } from './model'

type Kind = Exclude<Scope['source'], 'incoming'>
export type ShadowOptions = {
  enabled: boolean
  // 根据本机群目录和授权计算，禁止接收对端提供的身份或目录。
  binding: (room: string, project: string, peer: string, source: Kind) => string | undefined
}
type Link = { scope: string; task: string | null; revision: number | null }
type LegacyItem = Extract<Item, { type: 'task' }>

// 只记录已发生的事实。这里不能启动执行器、重发帧或将结果交给模型。
export class LegacyShadow {
  private store?: TaskStore
  private active = false
  private counts = { created: 0, continued: 0, completed: 0, interrupted: 0, errors: 0, ignored: 0 }
  constructor(
    db: DatabaseSync,
    vault: () => Cipher,
    private options?: ShadowOptions
  ) {
    try {
      // 关闭后仍允许清除已经存在的影子记录，不在旧库创建表。
      if (
        !options?.enabled &&
        !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cw_meta'").get()
      ) {
        return
      }
      this.store = new TaskStore(db, vault)
      this.active = !!options?.enabled
      this.run((store) => this.reconcile(store))
    } catch {
      this.disable()
    }
  }
  diagnostics() {
    return { enabled: this.active, ...this.counts }
  }
  private disable() {
    this.active = false
    this.counts.errors++
    console.warn('CoWork 任务影子记录已停用，请检查本机存储')
  }
  private run<T>(fn: (store: TaskStore) => T, cleanup = false): T | undefined {
    if (!this.store || (!this.active && !cleanup)) {
      return
    }
    try {
      return this.store.atomic(() => fn(this.store!))
    } catch {
      this.disable()
    }
  }
  private current(p: Scope) {
    if (p.source === 'incoming') {
      return false
    }
    try {
      return this.options?.binding(p.service, p.project, p.principal, p.source) === p.binding
    } catch {
      return false
    }
  }
  private reconcile(store: TaskStore) {
    const { db } = store
    for (const row of db
      .prepare('SELECT scope,body FROM cw_profiles WHERE room IS NOT NULL')
      .all()) {
      const key = String(row.scope)
      const p = store.open<Scope>('cw_profiles', key, key, row.body)
      if (!db.prepare('SELECT 1 FROM messages WHERE room=?').get(p.service)) {
        store.remove(key)
        continue
      }
      const service = new TaskService(store, p, () => true)
      // 旧包撤权后会清空 binding，重新打开开关不能借用原来的等待轮次。
      if (p.source === 'legacy-auto') {
        const waiting = db
          .prepare("SELECT * FROM cw_tasks WHERE scope=? AND state='INPUT_REQUIRED'")
          .all(key)
        if (
          waiting.some(
            (r) =>
              !db
                .prepare('SELECT 1 FROM messages WHERE room=? AND id=? AND binding IS NOT NULL')
                .get(p.service, store.task(key, r).messageId)
          )
        ) {
          store.remove(key)
          continue
        }
      }
      // 目录暂时离线也会校验失败。保留密文供恢复，读取和续问仍须匹配当前授权。
      if (this.current(p)) {
        this.counts.interrupted += service.recover()
      }
    }
  }
  private link(store: TaskStore, room: string, id: string) {
    return store.db
      .prepare('SELECT scope,task,revision FROM cw_legacy_links WHERE room=? AND legacy=?')
      .get(store.hash('room', room), store.hash('legacy', room, id)) as Link | undefined
  }
  private saveLink(
    store: TaskStore,
    room: string,
    scope: string,
    op: Operation,
    revision?: number
  ) {
    store.db
      .prepare('INSERT INTO cw_legacy_links VALUES(?,?,?,?,?,?)')
      .run(
        store.hash('room', room),
        store.hash('legacy', room, op.messageId),
        scope,
        op.taskId ?? null,
        op.id,
        revision ?? null
      )
  }
  private profile(store: TaskStore, key: string) {
    const row = store.db.prepare('SELECT body FROM cw_profiles WHERE scope=?').get(key)
    return store.open<Scope>('cw_profiles', key, key, row?.body)
  }
  lookup(room: string, id: string) {
    return this.run((store) => {
      const link = this.link(store, room, id)
      if (!link) {
        return
      }
      const p = this.profile(store, link.scope)
      if (!this.current(p)) {
        return
      }
      const service = new TaskService(store, p, () => true)
      return {
        operation: service.operation(id),
        detail: link.task ? service.history(link.task) : undefined,
      }
    })
  }
  private start(store: TaskStore, room: string, m: LegacyItem, source: Kind, clarifying: boolean) {
    const binding = this.options?.binding(room, m.project, m.peer!, source)
    if (!binding) {
      return
    }
    const profile: Scope = {
      source,
      service: room,
      project: m.project,
      principal: m.peer!,
      binding,
    }
    const service = new TaskService(store, profile, () => true)
    const scope = service.scope
    if (m.mine) {
      const operation = store.delivery(scope, m.id, 'queued')
      this.saveLink(store, room, scope, operation)
      return
    }
    const parent = m.replyTo && this.link(store, room, m.replyTo)
    const prior =
      parent && parent.scope === scope && parent.task ? service.get(parent.task) : undefined
    // 同一个请求补充只能有一个赢家。旧端分叉追问不覆盖另一轮的状态。
    if (
      prior &&
      !terminal(prior.state) &&
      (prior.state !== 'INPUT_REQUIRED' || prior.messageId !== m.replyTo)
    ) {
      this.counts.ignored++
      return
    }
    const continuation = prior?.state === 'INPUT_REQUIRED'
    let { task } = service.submit({
      messageId: m.id,
      text: modelQuestion(m.text),
      ...(m.image ? { attachmentDigest: store.hash('image', m.image) } : {}),
      ...(prior
        ? {
            contextId: prior.contextId,
            ...(continuation
              ? { taskId: prior.id, revision: prior.revision }
              : { referenceTaskIds: [prior.id] }),
          }
        : {}),
    })
    if (!clarifying && task.state === 'SUBMITTED') {
      task = service.claim(task.id, task.revision)
    }
    this.saveLink(store, room, scope, service.operation(m.id)!, task.revision)
    this.counts[continuation ? 'continued' : 'created']++
  }
  begin(room: string, m: Item) {
    if (m.type === 'task' && m.peer && !m.mine && !m.sample && !m.cancelled && !m.result) {
      this.run((store) => {
        if (!this.link(store, room, m.id)) {
          this.start(store, room, m, 'legacy-auto', false)
        }
      })
    }
  }
  record(room: string, item: Item, old?: Item, auto?: Observation) {
    if (!this.active || item.type !== 'task' || !item.peer || item.sample) {
      return
    }
    const m = item
    const observed = auto ?? m.localOutcome
    this.run((store) => {
      let link = this.link(store, room, m.id)
      const accepted = m.accepted && !old?.accepted && (!m.automation || m.automation === 'manual')
      const fresh = observed && m.result && !old?.result
      if (!link && !m.cancelled && (m.mine ? !old : accepted || fresh)) {
        this.start(
          store,
          room,
          m,
          m.mine ? 'legacy-sent' : auto ? 'legacy-auto' : 'legacy-manual',
          observed?.outcome === 'clarify'
        )
        link = this.link(store, room, m.id)
      }
      if (!link) {
        return
      }
      const { scope } = link
      if (m.mine) {
        const delivery = m.result
          ? 'replied'
          : m.accepted
            ? 'accepted'
            : m.ack
              ? 'delivered'
              : m.cancelled
                ? 'cancelled'
                : m.queued
                  ? 'queued'
                  : 'sent'
        store.delivery(scope, m.id, delivery)
        return
      }
      if (!link.task) {
        return
      }
      if (fresh && observed) {
        const p = this.profile(store, scope)
        if (!this.current(p)) {
          return
        }
        const service = new TaskService(store, p, () => true)
        const t = service.get(link.task)
        if (t.messageId !== m.id || terminal(t.state) || t.revision !== link.revision) {
          return
        }
        const { outcome, summary } = observed
        check(['clarify', 'completed', 'blocked', 'failed'].includes(outcome))
        service.finish(
          t,
          outcome === 'clarify'
            ? 'INPUT_REQUIRED'
            : outcome === 'completed'
              ? 'COMPLETED'
              : 'FAILED',
          modelQuestion(summary),
          outcome
        )
        this.counts.completed++
      } else if (!m.result && m.automation === 'manual' && old?.automation === 'running') {
        this.interrupt(room, m.id)
      }
      if (m.result) {
        store.delivery(scope, m.id, m.reported ? 'confirmed' : 'returning', link.task)
      }
    })
  }
  interrupt(room: string, id: string) {
    this.run((store) => {
      const link = this.link(store, room, id)
      if (link?.task) {
        const service = new TaskService(store, this.profile(store, link.scope), () => true)
        const task = service.get(link.task)
        if (task.messageId === id && task.state === 'WORKING') {
          // 旧执行器没有可验证的停止回执，不用 CANCELED 冒充已经停止。
          service.interrupt(task.id, task.runId!)
          this.counts.interrupted++
        }
      }
    })
  }
  clear(room: string, devices?: string[]) {
    this.run((store) => {
      const peers = devices?.map((device) => store.hash('peer', device))
      for (const row of store.db
        .prepare('SELECT scope,peer FROM cw_profiles WHERE room=?')
        .all(store.hash('room', room))) {
        if (!peers || peers.includes(String(row.peer))) {
          store.remove(String(row.scope))
        }
      }
    }, true)
  }
}
