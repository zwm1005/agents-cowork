import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'

const out = await build({
  stdin: {
    contents: `
      export { safeAutoReply } from './src/auto-reply'
      export { Automatic, clarificationIssue } from './src/automatic'
      export { createGroupRouter } from './src/agents/group-router'
      export { AutoClient } from './src/auto-client'
      export { History } from './src/history'
    `,
    resolveDir: process.cwd(),
  },
  platform: 'node',
  format: 'esm',
  bundle: true,
  write: false,
})
const { safeAutoReply, Automatic, clarificationIssue, createGroupRouter, AutoClient, History } =
  await import(
    'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].contents).toString('base64')
  )
const room = 'demo'
const device = 'B1111111'
const ctx = { entry: 'group', scopeId: room, principal: device, grantRevision: 3 }
const noop = () => {}
const marker = () => randomUUID().replaceAll('-', '')
function workspace(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'acw-public-test-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

// 同一组虚构的模型输出分别经过两套实际的群内路由，所有外部依赖均留在内存。
function runTask(managed, root, text, summary, outcome = 'completed', previous) {
  const q = { room, project: 'sample', device, id: marker(), text, agentRevision: 3 }
  if (previous) {
    q.replyTo = 'previous'
  }
  const work = { summary, outcome }
  const intent = { intent: 'task' }
  let snippets,
    recorded,
    saved = false
  const remember = () => {
    saved = true
  }
  const capture = (data) => {
    snippets = data.snippets
    return work
  }
  const instance = managed
    ? createGroupRouter({
        policy: {
          context: () => ctx,
          grant: () => ({
            root,
            mode: 'groupRead',
            agent: { agentRef: 'demo', kind: 'codex', source: 'desktop' },
          }),
        },
        sessions: { bind: remember, byMessage: () => ({ messageId: 'previous' }) },
        history: {
          get: (_, id) =>
            id === 'previous'
              ? { type: 'task', peer: device, text: previous, result: '请补充 · 哪个版本？' }
              : { type: 'task', peer: device, text },
        },
        connected: () => true,
        accepted: noop,
        service: {
          analyze: async (_, request) => ({ runId: request }),
          async *events(_, request) {
            const result = request.purpose === 'intent' ? intent : capture(request)
            yield { kind: 'analysis', state: 'completed', result }
          },
        },
      })
    : new Automatic(
        async (mode, input) => (mode === 'review' ? intent : capture(input)),
        () => ({ root, local: false }),
        noop,
        undefined,
        () => ({ turns: [{ question: previous, reply: '请补充 · 哪个版本？' }] }),
        remember
      )
  return instance
    .enqueue(
      q,
      (v) => {
        recorded = v
      },
      noop
    )
    .then((reply) => ({ reply, snippets, recorded, saved }))
}
for (const managed of [false, true]) {
  const name = managed ? '群成员授权' : '默认只读'
  test(name + ' · 结论和受阻摘要先去除凭据，纯凭据转人工且不记忆', async (t) => {
    const root = workspace(t)
    const value = marker()
    for (const outcome of ['completed', 'blocked']) {
      const r = await runTask(managed, root, '计算', '结果为 42。api_key=' + value, outcome)
      assert.equal(r.reply.kind, 'result')
      assert.match(r.reply.text, /结果为 42/)
      assert.equal(r.recorded.outcome, outcome)
      assert.ok(r.reply.text.endsWith(r.recorded.summary))
      assert.ok(!JSON.stringify(r).includes(value))
      const withheld = await runTask(managed, root, '计算', 'api_key=' + value, outcome)
      assert.equal(withheld.reply.kind, 'manual')
      assert.equal(withheld.recorded, undefined)
      assert.equal(withheld.saved, false)
      assert.ok(!JSON.stringify(withheld).includes(value))
    }
    const prompt = '请说明是否已经重置密码，不要发送具体内容。'
    const follow = await runTask(managed, root, '确认', prompt, 'clarify')
    assert.equal(follow.reply.text, '请补充 · ' + prompt)
    assert.equal(follow.recorded.outcome, 'clarify')
    assert.equal(
      (await runTask(managed, root, '确认', '请提供你的密码', 'clarify')).reply.kind,
      'manual'
    )
  })
  test(name + ' · 文字任务不取源码，同一条追问仅沿用必要的项目范围', async (t) => {
    const root = workspace(t)
    writeFileSync(join(root, 'calendar.ts'), 'export const calendar = "selection-example"')
    const project = '请结合项目分析 calendar 模块'
    const isolated = await runTask(managed, join(root, 'missing'), '翻译 calendar', '日历')
    assert.equal(isolated.reply.kind, 'result')
    assert.deepEqual(isolated.snippets, [])
    for (const [text, previous, include] of [
      ['仅将我贴的文本 calendar 翻译为中文，无需查询项目。', undefined, false],
      ['分析下面的代码片段：calendar()', undefined, false],
      ['润色这个项目介绍：calendar', undefined, false],
      ['解释 calendar 的意思', undefined, false],
      ['查看截图中的 calendar 报错', undefined, false],
      ['请分析报错：calendar.ts:50 内容为空', undefined, false],
      ['请总结以下文本：项目里有 calendar 模块', undefined, false],
      ['calculate calendar 3 + 4', undefined, false],
      [project, undefined, true],
      ['请只读分析 calendar 余额不足时的处理逻辑', undefined, true],
      ['Inspect calendar.ts in this repository', undefined, true],
      ['v2', project, true],
      ['不用读取项目，翻译 calendar', project, false],
      ['v2', '只看给出的文字，不查项目 calendar', false],
    ]) {
      const r = await runTask(managed, root, text, '已处理', 'completed', previous)
      assert.equal(r.reply.kind, 'result', text)
      assert.equal(r.snippets?.join('').includes('selection-example'), include, text)
    }
  })
}
test('技术讨论和索要凭据分开判断，追问保留长度及路径限制', () => {
  for (const text of [
    '本次请求未提供凭据，请检查本机登录状态。',
    '没有提供凭据，无法确认原因。',
    '密码重置流程是什么？',
    '请确认 Token 是否过期。',
    '请说明 API key 的轮换策略。',
    '验证码过期后如何重试？',
    'How does password reset work?',
    'What is a token?',
    '请提供最新 token 的过期时间',
    'API Key 为必填项',
    '请提供登录报错，不要发送密码。',
  ]) {
    assert.equal(clarificationIssue(text), undefined, text)
  }
  for (const text of [
    '未提供凭据，请提供你的密码',
    '尚未提供凭据，请把验证码发给我',
    '请提供你的密码',
    '请提供刷新 Token',
    '把验证码发给我',
    'Please share your API key',
    'What is your API key?',
    'token=' + marker(),
    '私钥是 ' + marker(),
    '邮箱 user@example.invalid',
    '/tmp/notes',
    '长'.repeat(801),
  ]) {
    assert.ok(clarificationIssue(text))
  }
})
function queue() {
  const messages = []
  const client = new AutoClient(
    {},
    { project: 'sample', channel: () => 'online', send: (_, m) => messages.push(m) },
    noop
  )
  client.policy(room, [device], { [device]: 3 })
  return { client, messages }
}
const task = (result, automation = 'ready') => ({
  type: 'task',
  id: marker(),
  peer: device,
  project: 'sample',
  at: Date.now(),
  text: '测试',
  mine: false,
  agentRevision: 3,
  result,
  automation,
})
test('待发送历史 · 跨版本恢复先处理旧结果，保留手动和已收回执的原文', (t) => {
  const root = workspace(t)
  const file = join(root, 'history.db')
  const vault = () => ({ seal: (s) => Buffer.from(s), open: (b) => b.toString() })
  const value = marker()
  const full = '已完成 · 密码=' + value
  const mixed = task('已完成 · 已排队。密码=' + value)
  const blocked = task(full, 'sent')
  const manual = task(full, 'manual')
  const done = { ...task(full, 'sent'), reported: true }
  new History(file, vault).close()
  const db = new DatabaseSync(file)
  for (const data of [mixed, blocked, manual, done]) {
    db.prepare('INSERT INTO messages(room,id,body) VALUES(?,?,?)').run(
      room,
      data.id,
      Buffer.from(JSON.stringify({ room, id: data.id, data }))
    )
  }
  db.close()
  const history = new History(file, vault)
  t.after(() => history.close())
  const [one, two, three, four] = history.read(room)
  assert.ok(!one.result.includes(value))
  assert.equal(two.result, undefined)
  assert.equal(two.automation, 'manual')
  assert.equal(three.result, full)
  assert.equal(four.result, full)
  history.write(room, [{ ...one, automation: 'sent' }])
  history.write(room, [{ ...two, result: '人工核对完成' }])
  assert.equal(history.get(room, mixed.id).result, one.result)
  const { client, messages } = queue()
  client.restore([mixed, blocked, manual, done])
  client.flush()
  client.flush()
  assert.equal(messages.length, 2)
  assert.ok(!messages[0].text.includes(value))
  assert.equal(messages[1].text, full)
})
test('脱敏 · 混合文本保留结论，只有敏感值时不发，重复检查结果稳定', () => {
  const value = marker()
  const formats = [
    'Authorization: Bearer ' + value,
    'X-API-Key: ' + value,
    'Cookie: sample=' + value + '; second=' + value,
    JSON.stringify({ password: value + ' and ' + value }),
    'access_token=' + value,
    '私钥是' + value,
    '验证码：' + value,
    '验证码 037291',
    'api_key ' + value,
    'Bearer ' + value,
    'sk-' + value,
    '-----BEGIN PRIVATE KEY-----\n' + value + '\n-----END PRIVATE KEY-----',
    value + '@example.invalid',
    '13800000000',
    'token=[凭据1]',
  ]
  for (const field of formats) {
    const clean = safeAutoReply('已完成 · 已恢复。\n' + field + '\n请复查')
    assert.ok(clean?.startsWith('已完成 · 已恢复。'))
    assert.ok(clean.endsWith('请复查'))
    assert.ok(!clean.includes(value))
    assert.ok(!clean.includes(field))
    assert.equal(safeAutoReply(clean), clean)
    assert.equal(safeAutoReply('已完成 · ' + field), undefined)
  }
  const clean = safeAutoReply(
    '结论 https://demo:' + value + '@example.invalid/path?token=' + value + '&v=3'
  )
  assert.ok(clean?.includes('example.invalid/path'))
  assert.ok(!clean.includes(value))
  for (const plain of [
    '验证码为何过期？',
    'API key is expired',
    '3 × 9 = 27',
    '\u0060\u0060\u0060ts\nexport const result = 42\n\u0060\u0060\u0060',
    '路径 /tmp/sample.ts',
    'https://example.invalid/docs',
  ]) {
    assert.equal(safeAutoReply(plain), plain)
  }
})
test('在线和断线补发都使用相同的脱敏结果，无可分享内容不进入发送队列', async () => {
  const value = marker()
  const messages = []
  let online = true
  let reply
  let rows = [task(undefined), task(undefined), task(undefined)]
  const bridge = { runAuto: async () => ({ kind: 'result', text: reply }) }
  const group = {
    project: 'sample',
    channel: () => (online ? 'one' : undefined),
    send: (_, msg) => messages.push(msg),
  }
  const client = new AutoClient(bridge, group, (fn) => {
    rows = fn(rows)
  })
  client.policy(room, [device], { [device]: 3 })
  reply = '已完成 · 队列正常。token=' + value
  await client.receive(rows[0].id, device, 'test')
  online = false
  await client.receive(rows[1].id, device, 'test')
  reply = '已完成 · token=' + value
  await client.receive(rows[2].id, device, 'test')
  assert.equal(messages.length, 1)
  assert.equal(rows[2].automation, 'manual')
  assert.equal(rows[2].result, undefined)
  online = true
  client.flush()
  client.flush()
  assert.equal(messages.length, 2)
  assert.equal(messages[0].text, messages[1].text)
  assert.equal(rows[1].result, messages[1].text)
  assert.ok(!JSON.stringify({ messages, rows }).includes(value))
})
test('已授权的本机助手和远程文字答复也要复核，手动回复保持原文', async (t) => {
  const root = workspace(t)
  const value = marker()
  const q = { room, device, id: marker(), project: 'sample', agentRevision: 3, text: '请检查结果' }
  const answer = '操作已完成，api_key=' + value
  for (const mode of ['local', 'remoteText']) {
    const remote = mode === 'remoteText'
    const router = createGroupRouter({
      policy: {
        context: () => ctx,
        grant: () => ({
          mode,
          root,
          agent: {
            agentRef: 'demo',
            kind: remote ? 'a2a' : 'dsh',
            source: remote ? 'remote' : 'desktop',
          },
        }),
      },
      connected: () => true,
      accepted: noop,
      sessions: { bind: noop },
      history: { get: () => ({ peer: device, text: q.text }) },
      service: {
        run: async () => ({ runId: q.id }),
        async *events() {
          yield { state: 'completed', kind: 'result', outcome: 'answer', text: answer }
        },
      },
    })
    let recorded
    const result = await router.enqueue(
      q,
      (v) => {
        recorded = v
      },
      noop
    )
    assert.match(result.text, /操作已完成/)
    assert.ok(!JSON.stringify({ result, recorded }).includes(value))
  }
  const { client, messages } = queue()
  client.manual(q.id, device, answer)
  assert.equal(messages[0].text, answer)
})
