import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { buildSync } from 'esbuild'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { randomBytes, createCipheriv, createDecipheriv, randomUUID } from 'node:crypto'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'cowork-tasks-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
const bundle = join(tmp, 'tasks.cjs')
buildSync({
  stdin: {
    contents: `
  export {TaskStore} from './src/tasks/store'
  export {TaskService} from './src/tasks/service'
  export {TaskExecutor} from './src/tasks/executor'
  export {WorkClient} from './src/tasks/work-client'
  export {transitions,terminal} from './src/tasks/model'
  export {Automatic} from './src/automatic'
  export {History} from './src/history'
  `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: bundle,
})
const { TaskStore, TaskService, TaskExecutor, WorkClient, History, Automatic, transitions, terminal } = createRequire(
  import.meta.url
)(bundle)
const secret = randomBytes(32)
function vault() {
  return {
    seal(text) {
      const iv = randomBytes(12)
      const c = createCipheriv('aes-256-gcm', secret, iv)
      const data = Buffer.concat([c.update(text, 'utf8'), c.final()])
      return Buffer.concat([iv, c.getAuthTag(), data])
    },
    open(bytes) {
      const d = createDecipheriv('aes-256-gcm', secret, bytes.subarray(0, 12))
      d.setAuthTag(bytes.subarray(12, 28))
      return Buffer.concat([d.update(bytes.subarray(28)), d.final()]).toString()
    },
  }
}
const scope = {
  service: 'service-one',
  project: 'demo',
  source: 'incoming',
  principal: 'caller-one',
  binding: 'workspace-alpha',
}
const first = { messageId: 'msg:原题/1', text: '请排查测试订单' }
function create(t, file = ':memory:') {
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000')
  const store = new TaskStore(db, vault)
  const service = new TaskService(store, scope, () => true)
  return { db, store, service }
}
function worker(file, command, stage) {
  return [
    process.execPath,
    [
      '-e',
      `
    const {TaskService,TaskStore}=require(process.argv[1])
    const {DatabaseSync}=require('node:sqlite')
    const {createCipheriv,createDecipheriv,randomBytes}=require('node:crypto')
    const secret=Buffer.from(process.argv[2],'hex')
    ${vault.toString()}
    const db=new DatabaseSync(process.argv[3])
    db.exec('PRAGMA busy_timeout=5000')
    const s=new TaskService(new TaskStore(db,vault),${JSON.stringify(scope)},()=>true)
    const stage=process.argv[5]
    if(stage==='write'){
      db.function('crash',()=>process.exit(71))
      db.exec("CREATE TEMP TRIGGER crash BEFORE INSERT ON cw_messages BEGIN SELECT crash(); END")
    }
    if(stage==='artifact'){
      db.function('crash',()=>process.exit(71))
      db.exec("CREATE TEMP TRIGGER crash AFTER INSERT ON cw_artifacts BEGIN SELECT crash(); END")
    }
    try{
      const {task,created}=s.submit(JSON.parse(process.argv[4]))
      if(stage==='race'){
        console.log(created?'won':'duplicate')
      }else{
        if(stage==='submit'){
          process.exit(71)
        }
        const run=s.claim(task.id,task.revision)
        if(stage==='claim'){
          process.exit(71)
        }
        const answer='核对完成'
        if(stage==='computed'){
          process.exit(71)
        }
        s.finish(run,'COMPLETED',answer)
        if(stage==='sent'){
          s.confirmDelivery(task.messageId)
        }
        process.exit(71)
      }
    }catch(e){
      if(stage!=='race'){
        throw e
      }
      console.log(e.message)
    }
  `,
      bundle,
      secret.toString('hex'),
      file,
      JSON.stringify(command),
      stage,
    ],
  ]
}
test('T01 两个进程争同一请求，仅首个提交建单，改正文拒绝且身份分区', async (t) => {
  const file = join(tmp, 'race.sqlite')
  const { service, store } = create(t, file)
  const race = async (m) => (await promisify(execFile)(...worker(file, m, 'race'))).stdout.trim()
  assert.deepEqual((await Promise.all([race(first), race(first)])).sort(), ['duplicate', 'won'])
  assert.throws(() => service.submit({ ...first, text: '覆盖' }), /不同请求/)
  const other = new TaskService(store, { ...scope, principal: 'other' }, () => true)
  const a = service.submit(first).task
  const b = other.submit(first).task
  assert.notEqual(a.id, b.id)
  assert.throws(() => other.get(a.id), /不存在/)
  assert.throws(
    () => other.submit({ ...first, messageId: 'new', contextId: a.contextId }),
    /上下文不存在/
  )
  assert.throws(() => service.submit({ ...first, messageId: '' }))
  assert.throws(() => service.submit({ ...first, messageId: 'new', taskId: 'a'.repeat(32) }))
  assert.throws(() =>
    service.submit({ ...first, messageId: 'new', contextId: a.contextId, referenceTaskIds: [b.id] })
  )
  const run = service.claim(a.id, 1)
  const waiting = service.finish(run, 'INPUT_REQUIRED', '需要哪个环境？')
  const req = { ...first, taskId: a.id, text: '测试', revision: waiting.revision }
  const results = await Promise.all(['A', 'B'].map((messageId) => race({ ...req, messageId })))
  assert.equal(results.filter((value) => value === 'won').length, 1)
  assert.equal(service.history(a.id).messages.length, 2)
})
test('T02 强退覆盖首次写入、提交、领取、计算后、产物落盘中、发送前后', (t) => {
  for (const stage of ['write', 'submit', 'claim', 'computed', 'artifact', 'before-send', 'sent']) {
    const file = join(tmp, stage + '.sqlite')
    const { service } = create(t, file)
    const exit = spawnSync(...worker(file, first, stage), { timeout: 10000 })
    assert.equal(exit.status, 71, exit.stderr.toString())
    const lost = ['claim', 'computed', 'artifact'].includes(stage)
    assert.equal(service.recover(), lost ? 1 : 0)
    assert.equal(service.recover(), 0)
    if (stage === 'write') {
      assert.equal(service.list().items.length, 0)
      assert.equal(service.operation(first.messageId), undefined)
      continue
    }
    const { task, created } = service.submit(first)
    assert.equal(created, false)
    assert.equal(task.state, lost ? 'FAILED' : stage === 'submit' ? 'SUBMITTED' : 'COMPLETED')
    assert.equal(task.artifact?.text, task.state === 'COMPLETED' ? '核对完成' : undefined)
    assert.equal(
      service.operation(first.messageId).delivery,
      stage === 'sent' ? 'confirmed' : stage === 'before-send' ? 'returning' : 'received'
    )
    if (lost) {
      assert.throws(() => service.claim(task.id, task.revision))
    }
  }
})
test('T03 多次澄清共享上下文，追问另建任务。补充重放与迟到结果不会回滚', (t) => {
  const { service, db } = create(t)
  const t1 = service.submit(first).task
  const wait = service.finish(t1, 'INPUT_REQUIRED', '补充日期', 'clarify')
  const second = { messageId: 'follow-1', taskId: t1.id, text: '昨天', revision: wait.revision }
  assert.throws(() => service.submit({ ...second, contextId: randomUUID() }))
  const a = service.submit(second).task
  const next = service.finish(a, 'INPUT_REQUIRED', '补充地点', 'clarify')
  assert.throws(() => service.submit({ ...second, messageId: 'stale' }))
  const third = { ...second, messageId: 'follow-2', text: '杭州', revision: next.revision }
  const b = service.submit(third).task
  assert.notEqual(a.runId, b.runId)
  assert.throws(() => service.finish(a, 'COMPLETED', '过期结果'))
  assert.throws(() => service.finish(b, 'COMPLETED', '受阻', 'blocked'), /结果与状态/)
  const done = service.finish(b, 'COMPLETED', '完成', 'completed')
  assert.deepEqual(service.finish(b, 'COMPLETED', '完成', 'completed'), done)
  assert.throws(() => service.finish(b, 'COMPLETED', '改写', 'completed'))
  for (const m of [first, second, third]) {
    assert.deepEqual(service.submit(m), { task: done, created: false })
  }
  assert.throws(() => service.submit({ ...third, messageId: 'new', revision: done.revision }))
  const child = service.submit({
    messageId: 'new',
    text: '再查一次',
    referenceTaskIds: [t1.id],
    contextId: t1.contextId,
  }).task
  assert.notEqual(child.id, t1.id)
  assert.equal(child.contextId, t1.contextId)
  assert.equal(service.context(child.contextId).id, child.contextId)
  assert.equal(child.workItemId, t1.workItemId)
  const parallel = service.submit({
    messageId: 'other',
    text: '另一个问题',
    contextId: t1.contextId,
  }).task
  assert.notEqual(parallel.workItemId, t1.workItemId)
  assert.deepEqual(
    new Set(service.list({ workItemId: t1.workItemId }).items.map((t) => t.id)),
    new Set([t1.id, child.id])
  )
  assert.equal(service.history(t1.id).messages.length, 3)
  assert.equal(service.history(t1.id).events.length, 6)
  assert.equal(db.prepare('SELECT count(*) n FROM cw_artifacts').get().n, 1)
  assert.equal(service.list({ contextId: t1.contextId }).items.length, 3)
})
test('T03 排序游标绑定身份与筛选条件，运行中撤权后旧句柄不可读写', (t) => {
  const { service, store } = create(t)
  for (let i = 0; i < 5; i++) {
    service.submit({ ...first, messageId: 'page-' + i })
  }
  const page = service.list({ limit: 2 })
  const tail = service.list({ cursor: page.cursor })
  assert.equal(new Set([...page.items, ...tail.items].map((t) => t.id)).size, 5)
  assert.throws(() => service.list({ state: 'SUBMITTED', cursor: page.cursor }))
  let granted = true
  const other = new TaskService(store, { ...scope, epoch: 1 }, () => granted)
  assert.throws(() => other.list({ cursor: page.cursor }))
  const task = other.submit(first).task
  granted = false
  assert.throws(() => other.get(task.id))
  assert.throws(() => other.submit(first))
  assert.throws(() => other.claim(task.id, 1))
})
test('T04 排队、运行和等待补充的取消规则不同，迟到完成不能覆盖已确认停止', (t) => {
  const { service } = create(t)
  const a = service.submit(first).task
  const b = service.submit({ ...first, messageId: 'B' }).task
  const active = service.claim(a.id, 1)
  const pending = service.requestCancel(a.id, 2)
  assert.equal(pending.state, 'WORKING')
  assert.equal(pending.cancelRequested, true)
  assert.throws(() => service.confirmStopped(a.id, randomUUID()))
  assert.equal(service.confirmStopped(a.id, active.runId).state, 'CANCELED')
  assert.throws(() => service.finish(active, 'COMPLETED', '迟到'))
  assert.equal(service.requestCancel(b.id, 1).state, 'CANCELED')
  const c = service.submit({ ...first, messageId: 'C' }).task
  const waiting = service.finish(c, 'INPUT_REQUIRED', '哪个项目？')
  assert.equal(service.requestCancel(c.id, waiting.revision).state, 'CANCELED')
  const d = service.submit({ ...first, messageId: 'D' }).task
  const run = service.claim(d.id, 1)
  service.requestCancel(d.id, 2)
  assert.equal(service.finish(run, 'COMPLETED', '先到').state, 'COMPLETED')
  assert.throws(() => service.confirmStopped(run.id, run.runId))
  const e = service.submit({ ...first, messageId: 'E' }).task
  const auth = service.finish(service.claim(e.id, 1), 'AUTH_REQUIRED', '等待授权')
  assert.throws(() =>
    service.submit({ ...first, messageId: 'F', taskId: e.id, revision: auth.revision })
  )
  const resumed = service.claim(e.id, auth.revision)
  assert.equal(service.finish(resumed, 'REJECTED', '策略拒绝').state, 'REJECTED')
  for (const state of ['COMPLETED', 'FAILED', 'CANCELED', 'REJECTED']) {
    assert(terminal(state))
    assert.deepEqual(transitions[state], [])
  }
})
const request = {
  room: 'a'.repeat(32),
  id: 'b'.repeat(32),
  device: 'AAAA1111',
  text: '查一下支付',
  project: 'demo',
}
test('不同群同时执行，同群仍按接单顺序处理', async () => {
  const executor = new TaskExecutor()
  const firstStarted = Promise.withResolvers()
  const otherStarted = Promise.withResolvers()
  const secondStarted = Promise.withResolvers()
  const releaseFirst = Promise.withResolvers()
  const releaseOther = Promise.withResolvers()
  let secondEntered = false
  const a = executor.run(request, async () => {
    firstStarted.resolve()
    await releaseFirst.promise
    return 'A1'
  }, () => '停止')
  const a2 = executor.run({ ...request, id: 'e'.repeat(32) }, async () => {
    secondEntered = true
    secondStarted.resolve()
    return 'A2'
  }, () => '停止')
  const b = executor.run({ ...request, room: '2'.repeat(32) }, async () => {
    otherStarted.resolve()
    await releaseOther.promise
    return 'B1'
  }, () => '停止')
  await Promise.all([firstStarted.promise, otherStarted.promise])
  assert.equal(secondEntered, false)
  releaseFirst.resolve()
  await secondStarted.promise
  assert.deepEqual(await Promise.all([a, a2]), ['A1', 'A2'])
  releaseOther.resolve()
  assert.equal(await b, 'B1')
})
test('任务中心跨群并行分析，停止一个群不影响另一群', async () => {
  const roomA = { id: '1'.repeat(32), self: 'AAAA1111' }
  const roomB = { id: '2'.repeat(32), self: 'AAAA1111' }
  const startedA = Promise.withResolvers()
  const startedB = Promise.withResolvers()
  const releaseA = Promise.withResolvers()
  const releaseB = Promise.withResolvers()
  const run = '3'.repeat(32)
  const id = '4'.repeat(32)
  const client = new WorkClient(
    ':memory:',
    vault,
    () => ({ base: 'http://127.0.0.1/', token: 'test' }),
    () => true,
    async (_mode, input) => {
      if (input.message.startsWith(roomA.id)) {
        startedA.resolve()
        await releaseA.promise
        return { outcome: 'completed', summary: 'A 完成' }
      }
      startedB.resolve()
      await releaseB.promise
      return { outcome: 'completed', summary: 'B 完成' }
    },
    async (_url, options) => {
      const body = JSON.parse(options.body)
      return {
        ok: true,
        json: async () => ({
          item: {
            title: body.room,
            round: 1,
            runs: [{ id: run, device: body.device, state: 'WORKING', version: 1 }],
          },
          events: [],
        }),
      }
    }
  )
  const a = client.call(roomA, { op: 'analyze', id, run }, () => undefined)
  const b = client.call(roomB, { op: 'analyze', id, run }, () => undefined)
  await Promise.all([startedA.promise, startedB.promise])
  client.stop(roomA.id)
  releaseA.resolve()
  releaseB.resolve()
  await assert.rejects(a)
  assert.deepEqual(await b, { summary: 'B 完成', outcome: 'completed' })
  client.close()
})
test('T04 单任务中断、指定设备撤权、切群均不影响其他排队任务', async () => {
  for (const kind of ['cancelTask', 'revoke', 'switch']) {
    const started = Promise.withResolvers()
    const finish = Promise.withResolvers()
    const events = []
    const runner = new Automatic(
      async (mode, input, signal) => {
        if (mode === 'review') {
          return { intent: 'task' }
        }
        if (input.message === request.text) {
          started.resolve(signal)
          await finish.promise
        }
        return { outcome: 'completed', summary: '本轮结果' }
      },
      () => ({ root: tmp, local: false }),
      () => {}
    )
    const other = {
      ...request,
      id: 'd'.repeat(32),
      text: '第二个问题',
      device: 'BB222222',
      room: kind === 'switch' ? '2'.repeat(32) : request.room,
    }
    const a = runner.enqueue(request, (e) => events.push(e))
    const b = runner.enqueue(other)
    const signal = await started.promise
    assert.equal(
      kind === 'cancelTask'
        ? runner.cancelTask(request.room, request.id)
        : runner.cancelRoom(request.room, kind === 'revoke' ? [request.device] : undefined),
      1
    )
    assert.equal(signal.aborted, true)
    finish.resolve()
    assert.equal((await a).kind, 'manual')
    assert.equal((await b).kind, 'result')
    assert.deepEqual(events, [undefined])
  }
})
const item = {
  type: 'task',
  at: Date.now(),
  project: 'demo',
  text: '私信正文不应明文保存',
  mine: false,
  id: request.id,
  peer: request.device,
}
const opts = { enabled: true, binding: () => scope.binding }
const room = request.room
test('旧链影子记录只认明确接单或澄清。接单前澄清、补充和后续追问均可定位', (t) => {
  const h = new History(':memory:', vault, opts)
  t.after(() => h.close())
  const write = (m, outcome, summary) => {
    h.write(room, [m])
    if (outcome !== 'clarify') {
      h.shadow.begin(room, m)
    }
    const answer = { ...m, result: '展示文案不提供状态', automation: 'ready' }
    h.write(room, [answer], undefined, { outcome, summary })
    h.write(room, [{ ...answer, reported: true }])
    return h.shadow.lookup(room, m.id)
  }
  const m = { ...item, id: '1'.repeat(32) }
  const c = write(m, 'clarify', '查哪个环境？')
  assert.equal(c.detail.task.state, 'INPUT_REQUIRED')
  assert.equal(c.detail.task.revision, 2)
  const second = { ...m, id: '2'.repeat(32), text: '预发', replyTo: m.id }
  const d = write(second, 'completed', '结果 42')
  assert.equal(c.detail.task.id, d.detail.task.id)
  assert.equal(d.detail.task.artifact.text, '结果 42')
  assert.equal(d.detail.messages.length, 2)
  assert.equal(d.operation.delivery, 'confirmed')
  const f = write({ ...item, id: '3'.repeat(32), replyTo: second.id }, 'blocked', '缺少权限')
  assert.equal(f.detail.task.state, 'FAILED')
  assert.equal(f.detail.task.outcome, 'blocked')
  assert.equal(f.detail.task.contextId, c.detail.task.contextId)
  assert.deepEqual(f.detail.task.referenceTaskIds, [d.detail.task.id])
  const other = write(
    { ...item, id: '4'.repeat(32), replyTo: second.id, peer: 'BB222222' },
    'completed',
    '不同来源'
  )
  assert.notEqual(other.detail.task.contextId, d.detail.task.contextId)
  assert.equal(h.shadow.diagnostics().errors, 0)
})
test('旧群聊、样例、自动分类及未授权消息不建单。远端已回复只更新投递状态', (t) => {
  const h = new History(':memory:', vault, opts)
  t.after(() => h.close())
  const ordinary = [
    { ...item, type: 'chat', id: '1'.repeat(32) },
    { ...item, id: '2'.repeat(32), sample: true, accepted: true },
    { ...item, id: '3'.repeat(32), automation: 'manual' },
    { ...item, id: '4'.repeat(32), intent: 'task' },
    { ...item, id: '5'.repeat(32), result: '已完成 · 普通人工消息' },
  ]
  h.write(room, ordinary)
  for (const row of ordinary) {
    assert.equal(h.shadow.lookup(room, row.id), undefined)
  }
  const outgoing = { ...item, mine: true, queued: true }
  h.write(room, [outgoing])
  h.write(room, [{ ...outgoing, queued: false, accepted: true, result: '已完成 · 未经证实' }])
  const view = h.shadow.lookup(room, item.id)
  assert.equal(view.operation.delivery, 'replied')
  assert.equal(view.detail, undefined)
  assert.equal(h.shadow.diagnostics().created, 0)
})
test('T05 保持旧密文与绑定，WAL 一致性备份、重复迁移、撤权降级、再次启用', () => {
  const file = join(tmp, 'upgrade.sqlite')
  const backup = join(tmp, 'backup.sqlite')
  let h = new History(file, vault)
  h.write(room, [item, { ...item, id: 'c'.repeat(32), queued: true, mine: true }])
  const grant = { root: '/demo/private', local: false }
  h.remember(request, grant)
  const sql = new DatabaseSync(file)
  const old = sql.prepare('SELECT body,binding FROM messages ORDER BY seq').all()
  assert(!sql.prepare("SELECT 1 FROM sqlite_master WHERE name='cw_tasks'").get())
  sql.prepare('VACUUM INTO ?').run(backup)
  h.close()
  const restored = new History(backup, vault)
  assert.equal(restored.read(room)[1].queued, true)
  assert.deepEqual(restored.binding(room, item.id).root, grant.root)
  restored.close()
  for (let i = 0; i < 2; i++) {
    h = new History(file, vault, opts)
    assert.deepEqual(sql.prepare('SELECT body,binding FROM messages ORDER BY seq').all(), old)
    h.close()
  }
  h = new History(file, vault, opts)
  h.write(room, [{ ...item, result: '请补充 · 环境', automation: 'ready' }], undefined, {
    outcome: 'clarify',
    summary: '环境',
  })
  h.close()
  // 模拟不认识新表的旧程序只解除原有消息授权。
  sql.prepare('UPDATE messages SET binding=NULL WHERE room=?').run(room)
  assert.equal(sql.prepare('SELECT count(*) n FROM cw_tasks').get().n, 1)
  h = new History(file, vault, opts)
  assert.equal(h.shadow.lookup(room, item.id), undefined)
  assert.equal(h.read(room)[1].queued, true)
  assert.equal(
    h.conversation({ ...request, id: 'd'.repeat(32), replyTo: item.id }, grant),
    undefined
  )
  assert.equal(h.shadow.diagnostics().errors, 0)
  h.close()
  sql.close()
  const bytes = readFileSync(file)
  for (const secret of [item.text, scope.binding, grant.root, '请补充']) {
    assert(!bytes.includes(secret))
  }
})
test('T05 迁移失败整笔回退，写入故障只回滚影子保存点，旧消息仍可用', () => {
  const file = join(tmp, 'rollback.sqlite')
  let h = new History(file, vault)
  h.write(room, [item])
  h.close()
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE cw_tasks (conflict INTEGER)')
  h = new History(file, vault, opts)
  assert.equal(h.shadow.diagnostics().enabled, false)
  assert.equal(h.read(room)[0].text, item.text)
  assert(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='cw_meta'").get())
  h.close()
  db.exec('DROP TABLE cw_tasks')
  h = new History(file, vault, opts)
  db.exec(
    "CREATE TRIGGER fail_event BEFORE INSERT ON cw_events BEGIN SELECT RAISE(ABORT,'fault'); END"
  )
  h.write(room, [{ ...item, accepted: true }])
  assert.equal(h.shadow.diagnostics().errors, 1)
  assert.equal(h.get(room, item.id).accepted, true)
  assert.equal(db.prepare('SELECT count(*) n FROM cw_tasks').get().n, 0)
  h.close()
  db.close()
})
test('T05 忘记群、关闭开关期间清理和撤权不影响其他群', () => {
  const file = join(tmp, 'forget.sqlite')
  const other = 'd'.repeat(32)
  let h = new History(file, vault, opts)
  for (const key of [room, other]) {
    h.write(key, [{ ...item, accepted: true }])
    assert.equal(h.shadow.lookup(key, item.id).detail.task.state, 'WORKING')
  }
  h.close()
  h = new History(file, vault)
  h.forget(room)
  h.close()
  h = new History(file, vault, opts)
  assert.equal(h.shadow.lookup(room, item.id), undefined)
  assert.equal(h.shadow.lookup(other, item.id).detail.task.state, 'FAILED')
  h.invalidate(other, [item.peer])
  assert.equal(h.shadow.lookup(other, item.id), undefined)
  assert.equal(h.read(other).length, 1)
  h.close()
})
test('T04 先存取消意图，停止失败保留待核实。执行器确认前允许正常完成', async (t) => {
  const { service, db } = create(t)
  const firstJob = service.submit(first).task
  const lease = service.claim(firstJob.id, 1)
  const pending = await service.cancel(lease.id, lease.revision, async (id) => {
    assert.equal(db.isTransaction, false)
    assert.equal(lease.runId, id)
    assert.equal(service.get(lease.id).cancelRequested, true)
    return false
  })
  assert(pending.cancelRequested)
  assert.equal(pending.state, 'WORKING')
  const completed = await service.cancel(pending.id, pending.revision, async () => {
    service.finish(lease, 'COMPLETED', '抢先完成')
    return true
  })
  assert.equal(completed.state, 'COMPLETED')
  const id = service.submit({ ...first, messageId: 'other' }).task.id
  const second = service.claim(id, 1)
  const stopped = await service.cancel(id, second.revision, async () => true)
  assert.equal(stopped.state, 'CANCELED')
  assert.throws(() => service.finish(second, 'COMPLETED', '迟到回调'))
})
test('T05 加密信封绑定表、作用域与记录键。跨记录调包直接拒绝', (t) => {
  const { service, db } = create(t)
  const one = service.submit(first).task
  const two = service.submit({ ...first, messageId: 'other' }).task
  db.prepare('UPDATE cw_tasks SET body=(SELECT body FROM cw_tasks WHERE id=?) WHERE id=?').run(
    one.id,
    two.id
  )
  assert.throws(() => service.get(two.id), /作用域不符/)
  assert.equal(service.get(one.id).id, one.id)
  db.exec("DELETE FROM cw_meta WHERE name='key'")
  assert.throws(() => new TaskStore(db, vault), /密钥丢失/)
  assert(!db.prepare("SELECT 1 FROM cw_meta WHERE name='key'").get())
})
test('T05 目录暂时离线时禁止读取，重新验证后可恢复已完成的任务', () => {
  const file = join(tmp, 'offline.sqlite')
  let h = new History(file, vault, opts)
  h.write(room, [{ ...item, accepted: true }])
  h.write(room, [
    {
      ...item,
      accepted: true,
      result: '完成',
      localOutcome: { outcome: 'completed', summary: '完成' },
    },
  ])
  const id = h.shadow.lookup(room, item.id).detail.task.id
  h.close()
  h = new History(file, vault, {
    enabled: true,
    binding: () => {
      throw Error('目录离线')
    },
  })
  assert.equal(h.shadow.lookup(room, item.id), undefined)
  h.close()
  h = new History(file, vault, opts)
  const restored = h.shadow.lookup(room, item.id).detail.task
  assert.equal(restored.id, id)
  assert.equal(restored.state, 'COMPLETED')
  h.close()
})
test('接单前澄清、DeepSeek 延迟接单与结构化结果不受展示前缀影响', async (t) => {
  const h = new History(':memory:', vault, opts)
  t.after(() => h.close())
  const results = ['COWORK_CHAT', '请补充 · 哪个城市？', '已完成 · 这是原始答复']
  let accepts = 0
  const runner = new Automatic(
    async () => assert.fail('不能改派 Codex'),
    () => ({ root: tmp, local: true, dshFingerprint: 'demo' }),
    () => {
      accepts++
    },
    undefined,
    () => ({ turns: [] }),
    undefined,
    async () => results.shift()
  )
  for (let i = 0; i < 3; i++) {
    const row = {
      ...item,
      id: String(i + 1).repeat(32),
      replyTo: i === 2 ? '2'.repeat(32) : undefined,
    }
    h.write(room, [row])
    let observation
    const result = await runner.enqueue(
      { ...request, id: row.id, text: row.text, replyTo: row.replyTo },
      (value) => {
        if (value) {
          observation = value
        } else {
          h.shadow.begin(room, row)
        }
      }
    )
    if (result.kind === 'result') {
      h.write(room, [{ ...row, result: result.text }], undefined, observation)
    }
    const view = h.shadow.lookup(room, row.id)
    if (i === 0) {
      assert.equal(view, undefined)
    } else if (i === 1) {
      assert.equal(accepts, 0)
      assert.equal(view.detail.task.state, 'INPUT_REQUIRED')
    } else {
      assert.equal(accepts, 1)
      assert.equal(view.detail.task.artifact.text, '已完成 · 这是原始答复')
      assert.equal(view.detail.messages.length, 2)
    }
  }
})
