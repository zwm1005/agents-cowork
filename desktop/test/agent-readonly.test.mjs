import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, realpathSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { buildSync } from 'esbuild'
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-readonly-')))
after(() => rmSync(dir, { recursive: true, force: true }))
const outfile = join(dir, 'test.cjs')
buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
  export {createReadonlyHost} from './src/agents/readonly-host'
  export {createReadonly} from './src/a2a/readonly'
  export {Broker} from './src/a2a/broker'
  export {TaskStore} from './src/tasks/store'
`,
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile,
})
const { createReadonlyHost, createReadonly, Broker, TaskStore } = createRequire(import.meta.url)(
  outfile
)
const ctx = { principal: 'AA112233', scopeId: 'room', grantRevision: 1, entry: 'board' }
const request = { purpose: 'boardDraft', text: '只分析公开的工作项', requestId: 'one' }
const signal = new AbortController().signal
test('宿主退出先中断隔离分析，状态落库后才关闭数据库', async (t) => {
  const file = join(dir, 'shutdown.sqlite')
  const ready = Promise.withResolvers()
  const host = createReadonlyHost(file, async (_mode, _body, signal) => {
    ready.resolve()
    return new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    )
  })
  const job = host.analyze(ctx, request, signal, () => true)
  await ready.promise
  host.close()
  await assert.rejects(job)
  await assert.rejects(host.analyze(ctx, request, signal, () => true))
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  assert.ok(
    ['failed', 'cancelled'].includes(db.prepare('SELECT state FROM agent_runs_v1').get().state)
  )
})
test('看板只使用公开正文、保留阶段回调，持久化重启不重复执行', async (t) => {
  const file = join(dir, 'analysis.sqlite')
  const stages = []
  const infer = t.mock.fn(async (mode, body, received, task, onStage) => {
    assert.equal(mode, 'work')
    assert.equal(task, undefined)
    assert.equal(received.aborted, false)
    assert.deepEqual(body, { message: request.text, snippets: [] })
    onStage('analyzing')
    return { outcome: 'completed', summary: '仅生成草稿' }
  })
  const host = createReadonlyHost(file, infer)
  const result = await host.analyze(
    ctx,
    request,
    signal,
    () => true,
    (phase) => stages.push(phase)
  )
  assert.equal(result.summary, '仅生成草稿')
  assert.deepEqual(stages, ['analyzing'])
  host.close()
  const reopened = createReadonlyHost(file, infer)
  t.after(() => reopened.close())
  await assert.rejects(reopened.analyze(ctx, request, signal, () => true))
  await assert.rejects(reopened.analyze(ctx, { ...request, text: '修改' }, signal, () => true))
  assert.equal(infer.mock.callCount(), 1)
  const raw = readFileSync(file)
  assert.equal(raw.includes(Buffer.from(request.text)), false)
  assert.equal(raw.includes(Buffer.from(result.summary)), false)
})
test('只读入口未授权、越权投递、撤权及错误返回都不交付结果', async (t) => {
  let valid = true
  const infer = t.mock.fn(async () => {
    valid = false
    return { outcome: 'completed', summary: '不得回传' }
  })
  const host = createReadonlyHost(':memory:', infer)
  t.after(() => host.close())
  await assert.rejects(host.analyze(ctx, request, signal, () => false))
  await assert.rejects(host.analyze({ ...ctx, entry: 'local' }, request, signal, () => true))
  await assert.rejects(host.analyze(ctx, { ...request, purpose: 'incoming' }, signal, () => true))
  await assert.rejects(host.analyze(ctx, { ...request, history: [] }, signal, () => true))
  await assert.rejects(host.analyze(ctx, request, signal, () => valid))
  assert.equal(infer.mock.callCount(), 1)
  const other = createReadonlyHost(':memory:', async () => ({
    intent: 'task',
    question: '',
    chatReply: '',
  }))
  t.after(() => other.close())
  await assert.rejects(other.analyze(ctx, request, signal, () => true))
})
test('A2A 入站沿真实 Broker→只读过滤→统一服务→隔离驱动，保留算术捷径、来源隔离和原消息去重', async (t) => {
  const home = realpathSync(mkdtempSync(join(dir, 'root-')))
  const db = new DatabaseSync(':memory:')
  const store = new TaskStore(db, () => ({
    seal: (text) => Buffer.from(text),
    open: (bytes) => bytes.toString(),
  }))
  const fallback = t.mock.fn()
  const infer = t.mock.fn(async (mode, body, signal, task) => {
    assert.equal(signal.aborted, false)
    assert.equal(mode, 'incoming')
    assert.equal(task, undefined)
    assert.deepEqual(body, { message: '请解释研发流程', history: [], snippets: [], references: [] })
    return { outcome: 'completed', summary: '先复现再验证' }
  })
  const host = createReadonlyHost(':memory:', infer)
  const runner = createReadonly(fallback, host.analyze)
  const broker = new Broker(store, runner)
  t.after(() => {
    broker.close()
    host.close()
    db.close()
  })
  const caller = broker.add(
    { source: 'incoming', principal: '来访者/A', binding: home, project: 'p', service: 'test' },
    home,
    () => true
  )
  const send = (messageId, text) => caller.send({ messageId, text }, false, signal)
  const arithmetic = await send('arithmetic', '19+23')
  assert.equal(arithmetic.task.artifact.text, '42')
  const rejected = await send('bad', '请修改文件')
  assert.equal(rejected.task.state, 'REJECTED')
  assert.equal(infer.mock.callCount(), 0)
  for (let i = 0; i < 2; i++) {
    const result = await send('opaque/原消息', '请解释研发流程')
    assert.equal(result.task.artifact?.text, '先复现再验证')
  }
  const partial = {
    root: home,
    history: [{ role: 'user', messageId: 'unsafe', text: '请解释研发流程' }],
    references: [],
    signal,
  }
  assert.equal((await runner(partial)).state, 'FAILED')
  assert.equal(infer.mock.callCount(), 1)
  assert.equal(fallback.mock.callCount(), 0)
})
