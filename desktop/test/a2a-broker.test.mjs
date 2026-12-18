import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID, createCipheriv, createDecipheriv } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { buildSync } from 'esbuild'

const bundle = buildSync({
  stdin: {
    contents: `
      export {Broker} from './src/a2a/broker'
      export {TaskStore} from './src/tasks/store'
      export {TaskService} from './src/tasks/service'
    `,
    resolveDir: process.cwd(),
  },
  write: false,
  bundle: true,
  format: 'esm',
  platform: 'node',
})
const { Broker, TaskService, TaskStore } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
)

function vault() {
  const secret = randomBytes(32)
  const cipher = {
    seal(value) {
      const iv = randomBytes(12)
      const enc = createCipheriv('aes-256-gcm', secret, iv)
      const raw = Buffer.concat([enc.update(value, 'utf8'), enc.final()])
      return Buffer.concat([iv, enc.getAuthTag(), raw])
    },
    open(raw) {
      const dec = createDecipheriv('aes-256-gcm', secret, raw.subarray(0, 12))
      dec.setAuthTag(raw.subarray(12, 28))
      return Buffer.concat([dec.update(raw.subarray(28)), dec.final()]).toString()
    },
  }
  return () => cipher
}
const profile = {
  service: 'a2a-unit',
  project: 'p2',
  source: 'incoming',
  principal: 'a',
  binding: 'workspace1',
}
const done = (text) => ({ state: 'COMPLETED', text })
const echo = async ({ history }) => done(history.at(-1).text)
function setup(t, runner = echo) {
  const db = new DatabaseSync(':memory:')
  const store = new TaskStore(db, vault())
  const broker = new Broker(store, runner)
  t.after(() => {
    broker.close()
    if (db.isOpen) {
      db.close()
    }
  })
  const add = (principal, allow = () => true) =>
    broker.add({ ...profile, principal }, '/demo', allow)
  return { db, store, broker, add }
}
function input(messageId, text = '分析', extra = {}) {
  return { messageId, text, ...extra }
}
function send(api, message, immediate = false, length, signal = new AbortController().signal) {
  return api.send(message, immediate, signal, length)
}

test('S01 直接答复持久化且不创建任务，同一编号不能在直接答复和任务间互换', async (t) => {
  const { broker, add, db } = setup(t)
  const api = add('a')
  const ask = input('opaque/自定义', '你能做什么？')
  const answer = await send(api, ask)
  assert.match(answer.direct.text, /只读/)
  assert.equal(api.list({}).total, 0)
  assert.equal(broker.busy, false)
  const row = db.prepare('SELECT body FROM cw_operations').get()
  assert.equal(Buffer.from(row.body).includes(answer.direct.text), false)
  broker.remove('a')
  const next = add('a')
  assert.deepEqual(await send(next, ask), answer)
  await assert.rejects(send(next, { ...ask, text: '求和' }), { code: -32602 })
  const initial = input('new', '计算 1+1', { contextId: answer.direct.contextId })
  const { task } = await send(next, initial)
  assert.equal(task.contextId, answer.direct.contextId)
  await assert.rejects(send(next, { ...initial, text: ask.text }), { code: -32602 })
  assert.equal(next.list({}).total, 1)
})

test('S02 多次同步等待，同一调用断开不取消执行，立即响应先保存再返回', async (t) => {
  const work = Promise.withResolvers()
  let calls = 0
  const { add, broker, db } = setup(t, async () => {
    calls++
    return work.promise
  })
  const api = add('a')
  const m = input('msg')
  const controller = new AbortController()
  const waiting = send(api, m, false, 0, controller.signal)
  const also = send(api, m)
  const submitted = await send(api, m, true, 0)
  assert.equal(submitted.task.state, 'SUBMITTED')
  assert.deepEqual(submitted.history, [])
  assert.equal(db.prepare('SELECT count(*) n FROM cw_tasks').get().n, 1)
  assert.equal(api.get(submitted.task.id).task.state, 'WORKING')
  assert.equal(broker.busy, true)
  controller.abort()
  await assert.rejects(waiting, { code: -32603 })
  work.resolve(done('已完成'))
  const completed = await also
  assert.equal(completed.task.id, submitted.task.id)
  assert.equal(completed.task.artifact.text, '已完成')
  assert.deepEqual(await send(api, m, true), completed)
  assert.equal(calls, 1)
  assert.equal(broker.busy, false)
})

test('S03 两条补充竞争、冲突上下文、重试和终态追问，历史与引用逐项匹配', async (t) => {
  const inputs = []
  const { add } = setup(t, async (request) => {
    inputs.push(request)
    if (inputs.length === 1) {
      return { state: 'INPUT_REQUIRED', text: '请补充' }
    }
    return done(inputs.length === 2 ? '42' : '84')
  })
  const api = add('a')
  const first = input('1', '求和')
  const { task } = await send(api, first)
  assert.equal(task.state, 'INPUT_REQUIRED')
  const supplement = input('2', '19 和 23', { taskId: task.id })
  await assert.rejects(send(api, { ...supplement, contextId: randomUUID() }), { code: -32602 })
  const answer = send(api, supplement)
  await assert.rejects(send(api, { ...supplement, messageId: 'late' }), { code: -32602 })
  const completed = await answer
  assert.equal(completed.task.id, task.id)
  assert.equal(completed.task.contextId, task.contextId)
  assert.deepEqual(
    completed.history.map((h) => [h.role, h.text]),
    [
      ['user', '求和'],
      ['agent', '请补充'],
      ['user', '19 和 23'],
    ]
  )
  assert.equal(completed.history[1].messageId, task.id + ':' + task.revision)
  assert.deepEqual(api.get(task.id, 1).history, completed.history.slice(-1))
  assert.deepEqual(inputs[1].history, completed.history)
  assert.deepEqual(await send(api, first), completed)
  assert.deepEqual(await send(api, supplement), completed)
  await assert.rejects(send(api, { ...supplement, text: '改了' }), { code: -32602 })
  await assert.rejects(send(api, { ...supplement, messageId: 'late' }), { code: -32004 })
  const next = await send(
    api,
    input('3', '乘二', { contextId: task.contextId, referenceTaskIds: [task.id] })
  )
  assert.notEqual(next.task.id, task.id)
  assert.equal(next.task.workItemId, task.workItemId)
  assert.equal(next.task.artifact.text, '84')
  assert.deepEqual(inputs[2].references, ['42'])
  assert.equal(inputs.length, 3)
})

test('S04 X01 相同时间按 ID 稳定翻页，筛选、游标、任务和上下文均隔离', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 4567 })
  const { add } = setup(t)
  const a = add('a')
  const b = add('b')
  const ids = []
  for (const id of ['01', '02', '03']) {
    ids.push((await send(a, input(id))).task.id)
  }
  const page = a.list({ limit: 2, state: 'COMPLETED', after: 4567 })
  const last = a.list({ limit: 2, state: 'COMPLETED', after: 4567, cursor: page.cursor })
  assert.equal(page.total, 3)
  assert.equal(last.total, 3)
  assert.equal(last.cursor, undefined)
  assert.deepEqual(
    [...page.items, ...last.items].map((row) => row.task.id),
    ids.sort().reverse()
  )
  assert.equal(page.items[0].task.artifact, undefined)
  assert.equal(page.items[0].history.length, 0)
  assert.equal(a.list({ after: 4568 }).total, 0)
  assert.equal(a.list({ contextId: 'not-mine' }).total, 0)
  const { id, contextId } = page.items[0].task
  assert.equal(a.list({ contextId, includeArtifacts: true }).items[0].task.artifact.text, '分析')
  assert.throws(() => a.list({ cursor: page.cursor, after: 4566, state: 'COMPLETED' }), {
    code: -32602,
  })
  assert.throws(() => b.list({ cursor: page.cursor, after: 4567, state: 'COMPLETED' }), {
    code: -32602,
  })
  assert.equal(b.list({ contextId }).total, 0)
  assert.throws(() => b.get(id), { code: -32001 })
  assert.throws(() => b.get('abc'), { code: -32001 })
  await assert.rejects(b.cancel(id), { code: -32001 })
  await assert.rejects(send(b, input('other', '尝试', { contextId })), { code: -32602 })
  await assert.rejects(send(b, input('other', '尝试', { taskId: id })), { code: -32001 })
  const share = await send(b, input('01'))
  await assert.rejects(
    send(b, input('other', '尝试', { contextId: share.task.contextId, referenceTaskIds: [id] })),
    { code: -32001 }
  )
})

test('S05 只允许一个任务在执行，取消队列、运行和等待中的任务，撤销后不再运行', async (t) => {
  const runs = []
  const { add, broker } = setup(t, async ({ history, signal }) => {
    const id = history[0].messageId
    runs.push(id)
    if (id === '1') {
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      )
    }
    if (id === '2') {
      return { state: 'INPUT_REQUIRED', text: '请补充' }
    }
    return done('ok')
  })
  const a = add('a')
  const b = add('b')
  const tasks = await Promise.all(['1', '2', '3', '4'].map((id) => send(a, input(id), true)))
  assert.deepEqual(runs, ['1'])
  await assert.rejects(send(a, input('5'), true), { code: -32000 })
  const duplicate = await send(a, input('1'), true)
  assert.equal(duplicate.task.id, tasks[0].task.id)
  assert.equal(a.list({}).total, 4)
  const next = send(b, input('other'))
  const canceled = await a.cancel(tasks[3].task.id)
  assert.equal(canceled.task.state, 'CANCELED')
  assert.deepEqual(await a.cancel(tasks[3].task.id), canceled)
  assert.equal((await a.cancel(tasks[0].task.id)).task.state, 'CANCELED')
  assert.equal((await next).task.state, 'COMPLETED')
  assert.equal((await a.cancel(tasks[1].task.id)).task.state, 'CANCELED')
  await assert.rejects(a.cancel(tasks[2].task.id), { code: -32002 })
  assert.deepEqual(runs, ['1', '2', '3', 'other'])
  assert.equal(broker.busy, false)
})

test('S05 使用了取消信号但执行器正常完成时，不能误报已取消', async (t) => {
  const { add } = setup(
    t,
    ({ signal }) =>
      new Promise((resolve) => signal.addEventListener('abort', () => resolve(done('已正常完成'))))
  )
  const api = add('a')
  const { task } = await send(api, input('race'), true)
  await assert.rejects(api.cancel(task.id), { code: -32002 })
  assert.equal(api.get(task.id).task.state, 'COMPLETED')
})

test('S07 R01 升级时恢复未执行任务，已领取但未落盘的结果不会重跑，旧历史保留', async (t) => {
  const calls = []
  const { add, store, broker } = setup(t, async ({ history }) => {
    calls.push(history[0].messageId)
    return done('新')
  })
  const prior = new TaskService(store, profile, () => true)
  const ready = prior.submit(input('one')).task
  const lost = prior.submit(input('two')).task
  prior.claim(lost.id, 1)
  const old = prior.submit(input('three')).task
  prior.finish(prior.claim(old.id, 1), 'COMPLETED', '旧')
  const a = add('a')
  await setImmediate()
  assert.equal(a.get(ready.id).task.state, 'COMPLETED')
  assert.equal(a.get(lost.id).task.state, 'FAILED')
  assert.match(a.get(lost.id).task.statusText, /核实/)
  assert.equal(a.get(old.id).task.artifact.text, '旧')
  assert.deepEqual(calls, ['one'])
  broker.remove('a')
  const next = add('a')
  assert.deepEqual((await send(next, input('one'))).task.artifact.text, '新')
  assert.deepEqual(calls, ['one'])
})

test('X02 在途撤权只中止相应调用者，关闭数据库后不回写迟到结果', async (t) => {
  const work = Promise.withResolvers()
  let signal
  const { add, broker, db } = setup(t, async (args) => {
    signal = args.signal
    return work.promise
  })
  const a = add('a')
  const b = add('b')
  const waiting = send(a, input('slow'))
  const other = send(b, input('other'))
  await setImmediate()
  broker.remove('a')
  await assert.rejects(waiting)
  assert.equal(signal.aborted, true)
  assert.equal(a.valid(), false)
  assert.equal(b.valid(), true)
  assert.throws(() => a.list({}))
  work.resolve(done('结束'))
  assert.equal((await other).task.artifact.text, '结束')
  const pending = send(b, input('later'))
  broker.close()
  db.close()
  await assert.rejects(pending)
  await setImmediate()
})

test('X03 执行错误及超限结果不泄露原文，消息写入失败不允许执行', async (t) => {
  let n = 0
  const { db, add } = setup(t, async () => {
    if (++n === 1) {
      throw Error('secret /admin')
    }
    return done('字'.repeat(360000))
  })
  const a = add('a')
  const failure = await send(a, input('error'))
  assert.equal(failure.task.state, 'FAILED')
  assert.doesNotMatch(failure.task.statusText, /secret|admin/)
  assert.equal((await send(a, input('big'))).task.state, 'FAILED')
  db.exec(
    "CREATE TEMP TRIGGER fail BEFORE INSERT ON cw_messages BEGIN SELECT RAISE(ABORT,'test'); END"
  )
  await assert.rejects(send(a, input('failure')))
  assert.equal(n, 2)
  assert.equal(a.list({}).total, 2)
})

test('S04 列表预览走首条消息索引，不读取产物和补充，禁止跨主体预览', async (t) => {
  const { add, store, db } = setup(t)
  const api = add('a')
  const { task } = await send(api, input('preview', '首条任务说明'))
  const reader = new TaskService(store, profile, () => true)
  const other = new TaskService(store, { ...profile, principal: 'b' }, () => true)
  const plans = db
    .prepare(
      'EXPLAIN QUERY PLAN SELECT id,body FROM cw_messages WHERE scope=? AND task=? ORDER BY revision LIMIT 1'
    )
    .all(reader.scope, task.id)
  assert.match(plans[0].detail, /cw_rounds/)
  db.exec("UPDATE cw_artifacts SET body=X'0102'")
  assert.throws(() => api.get(task.id))
  assert.equal(reader.preview(task.id, 2), '首条')
  assert.throws(() => other.preview(task.id, 2), /不存在/)
  const row = api.list({ historyLength: 1 }).items[0]
  assert.equal(row.history[0].text, '首条任务说明')
  assert.equal(row.task.artifact, undefined)
})

test('S05 停止未确认则继续标记待核实，收到确认后再进入取消终态', async (t) => {
  const stop = new AbortController()
  const work = Promise.withResolvers()
  let runSignal
  const { add } = setup(t, async ({ signal }) => {
    runSignal = signal
    return work.promise
  })
  const api = add('a')
  const { task } = await send(api, input('slow'), true)
  t.mock.method(AbortSignal, 'timeout', () => stop.signal)
  const canceling = api.cancel(task.id)
  stop.abort()
  await assert.rejects(canceling, { code: -32002 })
  const pending = api.get(task.id)
  assert.equal(pending.task.state, 'WORKING')
  assert.equal(pending.task.cancelRequested, true)
  work.reject(runSignal.reason)
  await setImmediate()
  assert.equal(api.get(task.id).task.state, 'CANCELED')
})

test('X02 凭据在运行中到期，旧句柄及等待者失效，本机标记中断并取消队列', async (t) => {
  const work = Promise.withResolvers()
  let valid = true
  const { add, store } = setup(t, () => work.promise)
  const a = add('a', () => valid)
  const accepted = await send(a, input('running'), true)
  const waiting = send(a, input('running'))
  const queued = await send(a, input('queued'), true)
  valid = false
  work.resolve(done('过期结果'))
  await assert.rejects(waiting)
  valid = true
  assert.equal(a.valid(), false)
  assert.throws(() => a.get(accepted.task.id))
  const local = new TaskService(store, profile, () => true)
  const interrupted = local.get(accepted.task.id)
  assert.equal(interrupted.state, 'FAILED')
  assert.equal(interrupted.artifact, undefined)
  assert.equal(local.get(queued.task.id).state, 'CANCELED')
})
