import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import { cipher } from './a2a-outbound-fixture.mjs'
import { until } from './agent-fixture.mjs'

const data = mkdtempSync(join(tmpdir(), 'cowork-interop-'))
after(() => rmSync(data, { recursive: true, force: true, maxRetries: 3 }))

// 默认用 Python 标准库，COWORK_A2A_PYTHON 指向安装了 a2a-sdk==1.4.1 的隔离环境时
// 通过 Python SDK 的 protobuf 类型解析请求、序列化服务卡片和全部业务响应。
const sdk = !!process.env.COWORK_A2A_PYTHON
const python =
  process.env.COWORK_A2A_PYTHON ||
  (existsSync('/opt/miniconda3/bin/python') ? '/opt/miniconda3/bin/python' : 'python3')
const missing =
  !sdk &&
  [python, 'openssl'].find(
    (bin) => spawnSync(bin, [bin === python ? '--version' : 'version']).error?.code === 'ENOENT'
  )

async function calculator(t, dir, token, replacement) {
  writeFileSync(
    join(dir, 'openssl.cnf'),
    [
      '[req]',
      'distinguished_name=dn',
      'prompt=no',
      'x509_extensions=ext',
      '[dn]',
      'CN=calculator.example',
      '[ext]',
      'subjectAltName=DNS:calculator.example',
    ].join('\n')
  )
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-config',
      'openssl.cnf',
      '-keyout',
      'key.pem',
      '-out',
      'cert.pem',
    ],
    { cwd: dir, stdio: 'ignore' }
  )
  const child = spawn(python, ['-I', resolve('test/a2a-outbound-service.py')], {
    cwd: dir,
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const closed = once(child, 'close')
  t.after(async () => {
    child.stdin.end()
    assert.equal((await closed)[0], 0)
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  async function inspect(command = 'status') {
    child.stdin.write(command + '\n')
    const line = await lines.next()
    assert.ok(!line.done, '独立 HTTPS 服务意外退出')
    return JSON.parse(line.value)
  }
  const { port, sdk: version } = await inspect(JSON.stringify({ token, replacement, sdk }))
  t.diagnostic('独立 Python HTTPS 服务 · ' + (version ? 'a2a-sdk ' + version : '标准库'))
  return { port, inspect }
}

async function bundle(dir, port) {
  const outfile = join(dir, 'interop.cjs')
  const route = {
    hostname: '127.0.0.1',
    family: 4,
    port,
    ca: readFileSync(join(dir, 'cert.pem'), 'utf8'),
  }
  await build({
    stdin: {
      contents: `export { createDesktopAgents } from './src/agents/desktop-host'
        export { phoneWorkspaces } from './src/agents/phone'
        export { TaskStore } from './src/tasks/store'
        export { listenA2A } from './src/a2a/server'`,
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    outfile,
    // 仅将这个测试包的域名解析和拨号目的地切到回环端口，证书信任仅随单次请求传递。
    // 实际 HTTPS 请求、SNI、主机名、对端和凭据检查都走正式代码。
    plugins: [
      {
        name: 'loopback',
        setup(b) {
          b.onLoad({ filter: /[/\\]agents[/\\]a2a[/\\]destination\.ts$/ }, () => ({
            contents:
              'export async function resolveTarget() { return ' + JSON.stringify(route) + ' }',
          }))
        },
      },
    ],
  })
  return createRequire(import.meta.url)(outfile)
}

test(
  'U11 · 独立进程 HTTPS 互通、逐次审批、断线查单、入站隔离与出站回退',
  {
    skip: missing && '缺少 ' + missing,
    timeout: 30000,
  },
  async (t) => {
    const token = randomBytes(32).toString('base64url')
    const replacement = randomBytes(32).toString('base64url')
    const { port, inspect } = await calculator(t, data, token, replacement)
    const { createDesktopAgents, phoneWorkspaces, TaskStore, listenA2A } = await bundle(data, port)
    const db = new DatabaseSync(':memory:')
    const codec = () => cipher
    const store = new TaskStore(db, codec)
    const unavailable = () => assert.fail('远程文字请求不得转交本机程序')
    const options = {
      data,
      codec,
      principal: 'computer',
      codexHome: data,
      locateCodex: unavailable,
      localDsh: unavailable,
      network: unavailable,
      history: { incomingStore: () => store },
      rooms: { list: () => [] },
      write: writeFileSync,
      enabled: () => true,
      connected: () => false,
      invalidate() {},
      accepted() {},
      changed() {},
      confirm: unavailable,
      choose: unavailable,
      workspaces: phoneWorkspaces(join(data, 'phone')),
    }
    let host = createDesktopAgents(options)
    t.after(async () => {
      await host.close()
      db.close()
    })
    async function call(command, ok = true) {
      const response = await host.call(command)
      const wire = JSON.stringify(response)
      assert.ok(!wire.includes(token) && !wire.includes(replacement))
      assert.equal(response.ok, ok, command.op + ' ' + (response.error ?? ''))
      return response
    }
    const status = async () => (await call({ op: 'status' })).state
    const service = (state) => state.agents.find((a) => a.source === 'remote')
    const run = (id) =>
      until(async () => {
        const row = (await status()).runs.find((r) => r.runId === id)
        return (
          row &&
          !['queued', 'starting', 'approval', 'running', 'stopping'].includes(row.state) &&
          row
        )
      })

    // 实际检查 SAN，失败的握手不应发出 HTTP 请求。
    await call({ op: 'discover', address: 'https://unexpected.example' }, false)
    assert.equal((await inspect()).cards, 0)
    async function register(secret, ref) {
      const { preview } = await call({ op: 'discover', address: 'https://calculator.example' })
      assert.equal(preview.endpoint, 'https://calculator.example/rpc')
      return call({
        op: 'saveRemote',
        discoveryRef: preview.discoveryRef,
        label: '独立计算服务',
        alias: '临时密钥',
        token: secret,
        agentRef: ref,
      })
    }
    const { state } = await register(token)
    const { agentRef } = service(state)
    const trial = (text) => ({ op: 'trial', agentRef, text })
    async function submit(command, decision = 'allowOnce') {
      const before = await inspect()
      await call(command)
      const request = await until(async () => (await status()).approvals[0])
      assert.equal(request.text, command.text)
      assert.deepEqual(await inspect(), before)
      const { runId, approvalId } = request
      await call({ op: 'decide', runId, approvalId, decision })
      return run(runId)
    }
    assert.equal(state.outbound, false)
    await call({ op: 'setOutbound', enabled: true })
    assert.equal((await submit(trial('拒绝这一条'), 'deny')).state, 'rejected')
    assert.deepEqual((await inspect()).calls, [])
    t.diagnostic('证书域名不符时无 HTTP 请求，审批拒绝后无消息发出')
    assert.equal((await submit(trial('直接 12 30'))).answer, '42')
    await until(async () => service(await status()).canDelegate)
    assert.equal((await submit(trial('异步 12 31'))).answer, '43')
    assert.deepEqual((await inspect()).calls, ['SendMessage', 'SendMessage', 'GetTask', 'GetTask'])
    t.diagnostic('直接回复 42，异步首次查单断线，第二次查单取回 43')
    const first = await submit(trial('20 加多少'))
    assert.equal(first.answer, '请补充第二个数')
    assert.equal((await submit({ op: 'supplement', runId: first.runId, text: '22' })).answer, '42')
    await call({ op: 'supplement', runId: first.runId, text: '再发一次' }, false)
    const lost = await submit(trial('收件后断线'))
    assert.equal(lost.state, 'unknown')
    assert.equal(lost.canQuery, false)
    assert.equal((await inspect()).calls.filter((op) => op === 'SendMessage').length, 5)
    t.diagnostic('补充一次后得到 42，拒绝重复补充。首次发送断线后保持未知，无重发')
    const pending = await submit(trial('20 加多少'))
    await call({ op: 'setOutbound', enabled: false })
    const snapshot = await inspect()
    await host.close()
    host = createDesktopAgents(options)
    assert.equal((await status()).outbound, false)
    await call(trial('停发后试运行'), false)
    await call({ op: 'query', runId: lost.runId }, false)
    assert.deepEqual(await inspect(), snapshot)
    const { state: cancelled } = await call({ op: 'cancel', runId: pending.runId })
    assert.equal(cancelled.runs[0].state, 'cancelled')
    assert.deepEqual((await inspect()).calls, [...snapshot.calls, 'CancelTask', 'GetTask'])
    t.diagnostic('关闭出站、重启后禁止新发，取消响应丢失后通过查单确认已取消')

    // 关闭出站时单独启动已有 P2，入站身份与出站 Bearer 各自独立。
    const inbound = randomBytes(32).toString('base64url')
    const listener = await listenA2A({
      port: 0,
      version: 'test',
      authenticate: (key) =>
        key === inbound ? { valid: () => true, list: () => ({ items: [], total: 0 }) } : undefined,
    })
    t.after(() => listener.close())
    const invoke = (key) =>
      fetch('http://127.0.0.1:' + listener.port + '/a2a', {
        method: 'POST',
        headers: {
          'A2A-Version': '1.0',
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + key,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ListTasks', params: {} }),
      })
    assert.equal((await invoke(token)).status, 401)
    assert.ok((await (await invoke(inbound)).json()).result)
    await listener.close()
    t.diagnostic('关闭出站时本机 P2 仍可查单，拒绝出站凭据')
    await call({ op: 'setOutbound', enabled: true })
    // 旧凭据失效，没有静默回退或自动重发。登记新凭据后必须再次验证。
    await inspect('rotate')
    await submit(trial('直接 12 32'))
    assert.equal(service(await status()).remote.status, 'authRequired')
    await call(trial('重新认证前禁止发送'), false)
    assert.equal(service((await register(replacement, agentRef)).state).canDelegate, false)
    assert.equal((await submit(trial('直接 12 33'))).answer, '45')
    await until(async () => service(await status()).canDelegate)
    const before = await inspect('move')
    await submit(trial('不能转给新地址'))
    assert.equal(service(await status()).remote.status, 'changed')
    const after = await inspect()
    assert.equal(after.cards, before.cards + 1)
    assert.deepEqual(after.calls, before.calls)
    assert.equal(after.unauthorized, 1)
    assert.deepEqual(after.violations, [])
    t.diagnostic('401 后须重新绑定并试运行，服务改址后停止发送，协议和请求头检查通过')
    t.diagnostic('独立服务收到的操作顺序 ' + after.calls.join(' → '))
  }
)
