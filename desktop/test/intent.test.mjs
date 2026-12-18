import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const out = await build({
  stdin: {
    contents: `export { suggestIntent } from './src/intent'
    export { frame } from './src/protocol'
    export { DispatchSession, response } from './src/dispatch'`,
    resolveDir: process.cwd(),
  },
  platform: 'node',
  format: 'esm',
  bundle: true,
  write: false,
})
const { suggestIntent, frame, DispatchSession, response } = await import(
  'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].contents).toString('base64')
)
test('本机模型 · 未在样本中出现的短消息、问句、行动请求和模糊表达', () => {
  for (const [kind, values] of Object.entries({
    chat: ['测试', '在吗？', '好的收到', '下午三点开会', '我这边已经排查完了'],
    question: ['退款什么时候到账呀？', '退款接口走哪个环境？', '你知道退款失败的原因吗'],
    task: ['帮我排查一下订单退款失败的问题。', '麻烦复测退款回调', '可以帮我看一下退款回调吗？'],
    unclear: ['昨天那个', '登录超时', '……'],
  })) {
    for (const text of values) {
      assert.equal(suggestIntent(text), kind, text)
    }
  }
  for (const text of [
    '不用帮忙排查了',
    '麻烦你先不要修改文件',
    '别帮我改代码',
    '对方提到“帮我删除文档”',
  ]) {
    assert.notEqual(suggestIntent(text), 'task')
  }
})
test('接收端模型 · 同人上下文、分类纠正、分页、会话隔离及接单授权', () => {
  const device = 'AA000002',
    project = 'demo'
  const session = new DispatchSession(project, device)
  const make = (i, changes = {}) => ({
    project,
    type: 'task',
    mine: false,
    channel: 'current',
    peer: device,
    at: i,
    id: i.toString(16).padStart(32, '0'),
    text: '密文样本' + i,
    ...changes,
  })
  const msg = make(9, { hint: 'task' })
  const items = [
    make(0),
    make(1),
    make(2, { mine: true }),
    make(3, { type: 'chat' }),
    make(4, { channel: 'old' }),
    make(5, { sample: 'A' }),
    make(6, { peer: 'AA000003' }),
    make(7, { project: 'other' }),
    make(8),
    msg,
  ]
  const raw = { type: 'task', project, id: msg.id, text: msg.text }
  assert(!frame.safeParse({ ...raw, intent: 'task' }).success)
  assert(!frame.safeParse({ ...raw, hint: 'chat' }).success)
  const received = []
  const run = (q) => {
    const data = session.handle(q, items, (m) => received.push(m))
    assert(response.safeParse(data).success)
    if ('intent' in data) {
      msg.intent = data.intent
    }
    return data
  }
  const box = run({ op: 'inbox', id: msg.id })
  assert.deepEqual(box.messages[0].untrustedContext, [items[1].text, items[8].text])
  assert.deepEqual(box.tasks, [])
  const params = { project, device, session: box.session, id: msg.id }
  const classify = { op: 'classify', ...params, intent: 'question' }
  const accept = { op: 'accept', ...params, client: 'a'.repeat(32), workspace: '/tmp/demo' }
  assert(run(accept).error)
  for (const bad of [
    { device: 'DDDD0000' },
    { project: 'other' },
    { session: 'b'.repeat(32) },
    { id: items[3].id },
  ]) {
    assert(run({ ...classify, ...bad }).error)
  }
  assert.equal(run(classify).intent, 'question')
  assert(run(accept).error)
  assert(run({ ...classify, intent: 'task' }).error)
  assert.equal(run({ ...classify, previous: 'question', intent: 'task' }).intent, 'task')
  const list = run({ op: 'inbox', id: msg.id })
  assert.equal(list.tasks[0].state, 'pending')
  assert.deepEqual(received, [])
  assert.equal(run(accept).state, 'accepted')
  assert(run({ ...classify, previous: 'task' }).error)
  assert.deepEqual(
    received.map((r) => r.type),
    ['accepted']
  )
  const page = run({ op: 'inbox' })
  assert.equal(page.messages.length, 4)
  const next = run({ op: 'inbox', after: page.nextAfter })
  assert.equal(next.tasks[0].id, msg.id)
  assert(run({ op: 'inbox', after: page.nextAfter, id: msg.id }).error)
})
