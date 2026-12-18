import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { buildSync } from 'esbuild'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, renameSync, mkdirSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
const dir = mkdtempSync(join(tmpdir(), 'p2-settings-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))
const bundle = join(dir, 'registry.cjs')
buildSync({
  stdin: {
    contents: `
  export {Registry} from './src/a2a/registry'
  export {History} from './src/history'
  export {loadPolicy, origin} from './src/a2a/policy'`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: bundle,
})
const { Registry, History, loadPolicy, origin } = createRequire(import.meta.url)(bundle)
function box() {
  const key = randomBytes(32)
  return () => ({
    seal(text) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      return Buffer.concat([iv, cipher.update(text), cipher.final(), cipher.getAuthTag()])
    },
    open(bytes) {
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
      cipher.setAuthTag(bytes.subarray(-16))
      return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString()
    },
  })
}
async function setup(
  t,
  run = async () => ({ state: 'COMPLETED', text: '测试产物' }),
  onRunning = () => {}
) {
  const parent = realpathSync(mkdtempSync(join(dir, 'isolated-')))
  const root = join(parent, 'demo')
  mkdirSync(root)
  const file = join(parent, 'history.sqlite')
  const cipher = box()
  const tokens = []
  const history = new History(file, cipher)
  const store = history.incomingStore()
  const fixture = createServer().listen(0, '127.0.0.1')
  await once(fixture, 'listening')
  const port = fixture.address().port
  fixture.close()
  await once(fixture, 'close')
  let instance
  const restart = async () => {
    await instance?.close()
    instance = new Registry({
      store: () => store,
      choose: async () => root,
      copy: (v) => tokens.push(v),
      onRunning,
      version: '1.0.0',
      run,
    })
  }
  await restart()
  t.after(async () => {
    await instance.close()
    history.close()
  })
  const call = (op, params) => instance.call({ op, ...params })
  const start = async () => {
    const state = await call('start', { port, publicOrigin: '' })
    assert.ok(state.running, state.error)
  }
  const issue = async (name) => {
    const state = await call('issue', { name, days: 1 })
    assert.ok(!state.error, state.error)
    return state.callers.at(-1).id
  }
  const rpc = async (index, method, params) => {
    const response = await fetch('http://127.0.0.1:' + port + '/a2a', {
      method: 'POST',
      headers: {
        'A2A-Version': '1.0',
        Authorization: 'Bearer ' + tokens[index],
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 's', method, params }),
    })
    return response.ok ? response.json() : response.status
  }
  return { call, issue, start, port, file, store, root, tokens, rpc, restart }
}
const request = {
  message: { role: 'ROLE_USER', messageId: 'test-original', parts: [{ text: '示例请求内容' }] },
}
test('A2A 策略 · 拒绝远程明文、重定向参数、用户信息、路径、控制字符和伪造 IPC', async (t) => {
  for (const address of [
    'http://localhost:80',
    'https://bad.example/a',
    'https://a@b',
    'https://x?token=1',
    'https://x/#test',
    'https://a\nb',
    'https://a:0',
  ]) {
    assert.throws(() => origin(address))
  }
  assert.equal(origin('https://example.org:8443/'), 'https://example.org:8443')
  const { call, port } = await setup(t)
  assert.ok((await call('choose', { root: '/' })).error)
  assert.ok((await call('start', { port, publicOrigin: '' })).error)
  await call('choose')
  assert.ok((await call('start', { port, publicOrigin: 'http://example.org' })).error)
  const other = createServer().listen(port, '127.0.0.1')
  await once(other, 'listening')
  t.after(() => other.close())
  const conflict = await call('start', { port, publicOrigin: '' })
  assert.match(conflict.error, /端口已被占用/)
  assert.equal(conflict.running, false)
})
test('A2A 策略 · 重启需显式开启，令牌只存摘要，任务与凭据隔离，过期即停止授权', async (t) => {
  let runs = 0
  const { call, port, issue, start, store, rpc, restart, tokens, file } = await setup(
    t,
    async () => {
      runs++
      return { state: 'COMPLETED', text: '测试产物' }
    }
  )
  await call('choose')
  await start()
  const caller = await issue('隔离调用者')
  const result = (await rpc(0, 'SendMessage', request)).result.task
  assert.ok(!JSON.stringify(loadPolicy(store)).includes(tokens[0]))
  assert.ok(!JSON.stringify(await call('status')).includes(tokens[0]))
  await restart()
  assert.equal((await call('status')).running, false)
  await assert.rejects(fetch('http://127.0.0.1:' + port + '/.well-known/agent-card.json'))
  assert.equal((await call('detail', { caller, id: result.id })).detail.result, '测试产物')
  await start()
  assert.equal((await rpc(0, 'SendMessage', request)).result.task.id, result.id)
  assert.equal(runs, 1)
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const bytes = readFileSync(file)
  for (const secret of [tokens[0], '隔离调用者', '测试产物', '示例请求内容']) {
    assert.ok(!bytes.includes(Buffer.from(secret)))
  }
  const clock = Date.now() + 86401000
  t.mock.method(Date, 'now', () => clock)
  assert.equal(await rpc(0, 'GetTask', { id: result.id }), 401)
})
test('A2A 策略 · 替换同路径目录使原绑定失效、停止监听，不向旧令牌发放新权限', async (t) => {
  const { root, call, issue, start, rpc } = await setup(t)
  await call('choose')
  await start()
  await issue('原权限')
  renameSync(root, root + '-old')
  mkdirSync(root)
  assert.equal(await rpc(0, 'SendMessage', request), 403)
  for (let n = 0; n < 30 && (await call('status')).running; n++) {
    await pause(100)
  }
  assert.equal((await call('status')).running, false)
  assert.equal((await call('choose')).callers.length, 0)
  await start()
  assert.equal(await rpc(0, 'SendMessage', request), 401)
})
test('A2A 策略 · 撤权中止同步请求，迟到结果不得发出，不影响另一主体', async (t) => {
  const ready = Promise.withResolvers()
  const { call, issue, start, rpc } = await setup(t, async ({ signal }) => {
    ready.resolve()
    await once(signal, 'abort')
    return { state: 'COMPLETED', text: '应被丢弃' }
  })
  await call('choose')
  await start()
  const id = await issue('将撤销')
  await issue('保留')
  const pending = rpc(0, 'SendMessage', request)
  await ready.promise
  await call('revoke', { id })
  assert.equal(await pending, 403)
  assert.equal(await rpc(0, 'ListTasks', {}), 401)
  assert.equal((await rpc(1, 'ListTasks', {})).result.totalSize, 0)
})

test('A2A 策略 · 撤销无法落盘时立即停服，旧令牌不再接收请求，重试后才能开启', async (t) => {
  const { call, issue, start, port, rpc, store } = await setup(t)
  await call('choose')
  await start()
  const id = await issue('授权 A')
  store.db.exec(
    "CREATE TRIGGER fail_policy BEFORE UPDATE ON cw_meta BEGIN SELECT RAISE(ABORT, 'storage'); END;"
  )
  const fail = await call('revoke', { id })
  assert.equal(fail.running, false)
  assert.match(fail.error, /撤销未保存/)
  await assert.rejects(rpc(0, 'ListTasks', {}))
  store.db.exec('DROP TRIGGER fail_policy')
  assert.match((await call('start', { port, publicOrigin: '' })).error, /重试撤销/)
  await call('revoke', { id })
  await start()
  assert.equal(await rpc(0, 'ListTasks', {}), 401)
})
test('A2A 策略 · 托盘已销毁时仍释放端口', async (t) => {
  const { call, start, port } = await setup(t, undefined, (port) => {
    if (!port) {
      throw Error('tray destroyed')
    }
  })
  await call('choose')
  await start()
  assert.equal((await call('stop')).running, false)
  await assert.rejects(fetch('http://127.0.0.1:' + port + '/.well-known/agent-card.json'))
})
test('A2A 桌面 · 多调用者超过一页后仍可查看并取消最早的待补充任务', async (t) => {
  const { call, start, issue, rpc } = await setup(t, async () => ({
    state: 'INPUT_REQUIRED',
    text: '待确认',
  }))
  await call('choose')
  await start()
  await issue('调用者 A')
  await issue('调用者 B')
  for (let i = 0; i < 31; i++) {
    const params = { message: { ...request.message, messageId: 'm' + i } }
    assert.ok((await rpc(i % 2, 'SendMessage', params)).result.task)
  }
  const first = await call('tasks')
  assert.equal(first.more, true)
  const next = await call('tasks', { page: 2 })
  assert.equal(next.more, false)
  assert.equal(new Set([...first.tasks, ...next.tasks].map((t) => t.id)).size, 31)
  const { caller, id } = next.tasks[0]
  await call('cancel', { caller, id })
  assert.equal((await call('detail', { caller, id })).detail.state, 'CANCELED')
})
