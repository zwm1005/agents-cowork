import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
const out = await build({
  entryPoints: ['src/dispatch.ts'],
  platform: 'node',
  format: 'esm',
  bundle: true,
  write: false,
})
const { DispatchSession } = await import(
  'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].contents).toString('base64')
)
test('派单凭据有效期和断线隔离，无回执不推断送达', (t) => {
  const batch = []
  const project = 'demo'
  const device = 'DDDDDDDD'
  const create = () => new DispatchSession(project, device)
  const session = create()
  const handle = (q, s = session) =>
    s.handle(q, batch, (m) => batch.push({ ...m, mine: true, at: Date.now() }))
  const clock = t.mock.method(Date, 'now', () => 10000)
  const ticket = handle({ op: 'status' }).ticket
  const assign = { op: 'assign', project, device, ticket, text: '排查测试' }
  assert(handle(assign, create()).error)
  clock.mock.mockImplementation(() => 130000)
  assert(handle(assign).error)
  assert.equal(batch.length, 0)
  const fresh = { ...assign, ticket: handle({ op: 'status' }).ticket }
  assert.equal(handle(fresh).state, 'sent')
  clock.mock.mockImplementation(() => 999000)
  assert.equal(handle(fresh).state, 'sent')
  assert.equal(batch.length, 1)
  assert.equal(handle({ op: 'task', id: fresh.ticket }).state, 'sent')
  assert(handle({ op: 'task', id: fresh.ticket }, create()).error)
  batch.push({
    id: 'f'.repeat(32),
    project,
    mine: true,
    type: 'task',
    text: '手写任务',
    result: '手写结果',
  })
  assert(handle({ op: 'task', id: batch[1].id }).error)
  batch[0].ack = true
  assert.equal(handle(fresh).state, 'delivered')
  batch[0].result = '仅测试回复'
  const reply = handle({ op: 'task', id: fresh.ticket })
  assert.equal(reply.state, 'replied')
  assert.equal(reply.untrustedReply, '仅测试回复')
})
test('收件箱分页只列出对方未结普通任务，聊天、样例、异项目和本机任务隔离', () => {
  const project = 'demo'
  const items = Array.from({ length: 10 }, (_, idx) => ({
    type: 'task',
    id: (idx + 1).toString(16).repeat(32),
    project,
    text: '任务' + idx,
    intent: 'task',
    mine: false,
    at: idx,
  }))
  items[0].mine = true
  items[1].type = 'chat'
  items[2].sample = 'A'
  items[3].project = 'another'
  items[4].result = '手工已回'
  const session = new DispatchSession(project, 'FFFFFFFF')
  const run = (q) => session.handle(q, items, () => assert.fail('不应发送'))
  const first = run({ op: 'inbox' })
  assert.deepEqual(
    first.tasks.map((m) => m.id),
    items.slice(5, 9).map((m) => m.id)
  )
  assert.equal(first.nextAfter, items[8].id)
  items[8].result = '翻页前收到回复'
  const next = run({ op: 'inbox', after: first.nextAfter })
  assert.deepEqual(
    next.tasks.map((m) => m.id),
    [items[9].id]
  )
  assert(!next.nextAfter)
  assert(run({ op: 'inbox', after: items[0].id }).error)
  for (const item of items.slice(0, 5)) {
    assert(
      run({
        op: 'accept',
        id: item.id,
        device: first.device,
        project,
        session: first.session,
        client: 'e'.repeat(32),
      }).error
    )
  }
})
test('接单凭据隔离，网络异常可重试，未收到结果回执不能标记已送达', () => {
  const device = 'ABCDEF22'
  const project = 'demo'
  const id = '0'.repeat(32)
  const client = '1'.repeat(32)
  const item = { type: 'task', id, project, text: '模拟任务', intent: 'task', mine: false, at: 100 }
  const session = new DispatchSession(project, device)
  const batch = [item]
  const log = []
  let offline = false
  const call = (q, s = session) =>
    s.handle(q, batch, (m) => {
      if (offline) {
        throw Error('网络中断')
      }
      log.push(m)
      if (m.type === 'result') {
        item.result = m.text
      }
    })
  const list = call({ op: 'inbox' })
  const request = {
    op: 'accept',
    id,
    client,
    device,
    project,
    session: list.session,
    workspace: '/tmp/demo',
  }
  assert(call(request, new DispatchSession(project, device)).error)
  const { claim } = call(request)
  assert.equal(call(request).claim, claim)
  assert(call({ ...request, client: '2'.repeat(32) }).error)
  const done = { op: 'complete', id, client, claim, outcome: 'failed', summary: '模拟数据校验失败' }
  assert(call({ ...done, client: '2'.repeat(32) }).error)
  assert(call(done, new DispatchSession(project, device)).error)
  offline = true
  assert.throws(() => call(done), /中断/)
  offline = false
  assert.equal(call({ op: 'inbox' }).tasks[0].state, 'accepted')
  assert.equal(call(done).state, 'returning')
  assert.equal(call(done).state, 'returning')
  assert.equal(call({ op: 'inbox' }).tasks[0].state, 'returning')
  item.reported = true
  assert.equal(call(done).state, 'confirmed')
  assert.deepEqual(call({ op: 'inbox' }).tasks, [])
  assert.deepEqual(log, [
    { type: 'accepted', project, id },
    { type: 'result', id, project, text: '未完成 · 模拟数据校验失败' },
  ])
})

test('手动接单 · 澄清只能回传一次，补充信息的上下文不混入其他私信', () => {
  const device = 'ABCDEF22'
  const project = 'demo'
  const id = '1'.repeat(32)
  const client = '2'.repeat(32)
  const first = {
    project,
    peer: device,
    id,
    text: '查哪个活动 token=SAMPLE',
    type: 'task',
    mine: false,
    intent: 'task',
    at: 10,
  }
  const batch = [first]
  const session = new DispatchSession(project, device)
  const run = (q) =>
    session.handle(q, batch, (m) => {
      if (m.type === 'result') {
        first.result = m.text
      }
    })
  const target = { project, device, client, session: run({ op: 'inbox' }).session }
  const { claim } = run({ ...target, op: 'accept', id })
  const ask = { op: 'complete', client, id, claim, outcome: 'clarify', summary: '请补充日期' }
  assert.equal(run(ask).state, 'returning')
  assert.equal(first.result, '请补充 · 请补充日期')
  assert.ok(run({ ...ask, summary: '改问题' }).error)
  first.reported = true
  const next = {
    ...first,
    id: '3'.repeat(32),
    intent: undefined,
    text: '明天',
    replyTo: id,
    result: undefined,
    reported: false,
  }
  batch.push({ ...first, id: '4'.repeat(32), text: '无关信息' }, next)
  const quoted = ['查哪个活动 token=[凭据1]', first.result]
  assert.deepEqual(run({ op: 'inbox', id: next.id }).messages[0].untrustedContext, quoted)
  first.peer = 'CCCCCCCC'
  assert.deepEqual(run({ op: 'inbox', id: next.id }).messages[0].untrustedContext, [])
  first.peer = device
  next.intent = 'task'
  assert.deepEqual(run({ op: 'inbox', id: next.id }).tasks[0].untrustedContext, quoted)
  assert.deepEqual(run({ ...target, op: 'accept', id: next.id }).untrustedContext, quoted)
})
