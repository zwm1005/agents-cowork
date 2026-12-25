import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'
import { response } from './agent-cli-model.mjs'

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-proxy-')))
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
beforeEach((t) => {
  for (const key of Object.keys(process.env)) {
    if (/^(ANTHROPIC|CLAUDE)_/.test(key) || key === 'HOME' || key === 'USERPROFILE') {
      const old = process.env[key]
      t.after(() => {
        process.env[key] = old
      })
      delete process.env[key]
    }
  }
  const home = mkdtempSync(join(dir, 'home-'))
  process.env.HOME = home
  if (process.platform === 'win32') {
    process.env.USERPROFILE = home
  }
  assert.equal(homedir(), home)
})
const outfile = join(dir, 'host.cjs')
await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
    export {codec} from './src/room-store'
    export {createDesktopAgents} from './src/agents/desktop-host'
    export {phoneWorkspaces} from './src/agents/phone-workspace'
    export {encryptedRegistry} from './src/agents/registry'
    export {createProgramDiscovery} from './src/agents/discovery'
    export {programNetwork} from './src/agents/proxy'
    export {automaticProgramProxy} from './src/codex-network'
  `,
  },
  define: {
    'process.env.DESK_TEST_HOME': JSON.stringify(dir),
    'process.env.DESK_TEST_VAULT': JSON.stringify(randomBytes(32).toString('hex')),
  },
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile,
  plugins: [
    {
      name: 'test-vault',
      setup(builder) {
        builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export const app={isPackaged:false},safeStorage={}',
        }))
      },
    },
  ],
})
const {
  codec,
  createDesktopAgents,
  phoneWorkspaces,
  encryptedRegistry,
  createProgramDiscovery,
  programNetwork,
  automaticProgramProxy,
} = createRequire(import.meta.url)(outfile)
const off = { mode: 'off' },
  auto = { mode: 'auto' }
const manual = (address) => ({ mode: 'manual', address })

function setup(t) {
  const data = mkdtempSync(join(dir, 'case-'))
  const file = join(data, 'agents.v1.dat')
  const registry = encryptedRegistry(file, codec, writeFileSync)
  const desktop = { codex: auto, dsh: off }
  const unavailable = () => assert.fail('独立程序不能使用桌面版网络和账号')
  const options = {
    data,
    codec,
    principal: 'computer',
    codexHome: data,
    locateCodex: unavailable,
    localDsh: unavailable,
    network: unavailable,
    desktopProxy: {
      read: (agent) => desktop[agent],
      save: (agent, value) => {
        desktop[agent] = value
      },
      auto: unavailable,
    },
    history: {},
    rooms: { list: () => [] },
    write: writeFileSync,
    enabled: () => true,
    connected: () => false,
    invalidate() {},
    accepted() {},
    changed() {},
    confirm: async () => true,
    workspaces: phoneWorkspaces(data),
  }
  let host = createDesktopAgents(options)
  t.after(() => host.close())
  const call = (cmd) => host.call(cmd)
  async function edit(cmd) {
    const result = await call(cmd)
    assert.ok(result.ok, result.error)
    return result.state
  }
  const status = () => edit({ op: 'status' })
  const row = async (ref) => (await status()).agents.find((a) => a.agentRef === ref)
  async function register(label, proxy, path = process.execPath) {
    const claude = path !== process.execPath
    if (!claude) {
      writeFileSync(join(data, 'fixture.cjs'), '(' + acp.toString() + ')()')
    }
    options.choose = async () => path
    const choice = await call({ op: 'choose', target: 'program' })
    const state = await edit({
      op: 'register',
      kind: claude ? 'claude' : 'acp',
      source: claude ? 'cli' : 'custom',
      label,
      path: choice.path,
      args: claude ? undefined : [join(data, 'fixture.cjs')],
      proxy,
      networkRef: 'direct',
    })
    return state.agents.find((a) => a.label === label).agentRef
  }
  async function restart(adjust) {
    await host.close()
    if (adjust) {
      const saved = registry.read()
      adjust(saved.agents)
      registry.write(saved)
    }
    host = createDesktopAgents(options)
  }
  return { file, data, desktop, options, call, edit, status, row, register, restart }
}

async function listen(t, handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  return 'http://127.0.0.1:' + server.address().port
}

async function until(check) {
  const deadline = Date.now() + 15000
  do {
    const result = await check()
    if (result) {
      return result
    }
    await delay(40)
  } while (Date.now() < deadline)
  assert.fail('未收到预期代理流量或程序答复')
}

test('网络配置只允许预期代理字段，不将环境凭据、错误代理或检测失败降级为直连', async (t) => {
  const h = setup(t)
  const [codex, dsh] = (await h.status()).agents
  const change = (agent, proxy) =>
    h.call({ op: 'setProxy', agentRef: agent.agentRef, revision: agent.revision, proxy })
  for (const proxy of [
    manual('http://name:secret@localhost:8080'),
    manual('https://host:8080/leak'),
    { ...auto, address: 'secret' },
    manual('0'),
  ]) {
    const result = await change(codex, proxy)
    assert.equal(result.ok, false)
    assert.ok(!JSON.stringify(result).includes('secret'))
  }
  assert.equal((await change(dsh, manual('socks4://127.0.0.1:9020'))).ok, false)
  assert.ok((await change(codex, manual('9020'))).ok)
  assert.equal((await change(codex, off)).ok, false)
  assert.deepEqual(h.desktop, { codex: manual('http://127.0.0.1:9020'), dsh: off })
  await assert.rejects(programNetwork(auto))
  await assert.rejects(
    programNetwork(auto, async () => ({ HTTPS_PROXY: 'http://user:secret@host:8080' }))
  )
  await assert.rejects(programNetwork(auto, async () => ({ HTTPS_PROXY: 'socks://127.0.0.1:1' })))
  const env = await programNetwork(auto, async () => ({
    http_proxy: '9020',
    ANTHROPIC_AUTH_TOKEN: 'secret',
  }))
  assert.ok(!JSON.stringify(env).includes('secret'))
  assert.equal(env.HTTPS_PROXY, env.http_proxy)
  assert.equal(env.https_proxy, h.desktop.codex.address)
})

test('同一程序的多个实例可以分别直连，切换其中一个不改变其他实例', async (t) => {
  const h = setup(t)
  const a = await h.register('日常', off)
  const b = await h.register('试用', off)
  assert.notEqual(a, b)
  const before = await h.row(b)
  for (const proxy of [manual('http://127.0.0.1:8123'), off]) {
    const { revision } = await h.row(a)
    await h.edit({ op: 'setProxy', agentRef: a, revision, proxy })
    assert.deepEqual((await h.row(a)).proxy, proxy)
    assert.deepEqual(await h.row(b), before)
  }
  await h.restart()
  assert.deepEqual((await h.row(a)).proxy, off)
  assert.deepEqual(await h.row(b), before)
})

test('旧程序仅复制一次桌面明确配置，自动代理不继承，后续修改桌面代理不影响实例', async (t) => {
  for (const choice of [manual('http://127.0.0.1:8100'), off, auto]) {
    const h = setup(t)
    const ref = await h.register('原实例', off)
    h.desktop.codex = choice
    await h.restart((agents) => {
      const { definition } = agents.find((a) => a.agentRef === ref)
      definition.networkRef = 'codex'
      delete definition.proxy
    })
    const first = await h.row(ref)
    h.desktop.codex = manual('http://127.0.0.1:8200')
    await h.restart()
    const current = await h.row(ref)
    assert.deepEqual(current, first)
    if (choice.mode === 'auto') {
      assert.equal(current.proxy, undefined)
      assert.equal(current.networkRef, 'codex')
      assert.equal((await h.call({ op: 'probe', agentRef: ref })).ok, false)
      await h.edit({ op: 'setProxy', agentRef: ref, revision: current.revision, proxy: off })
      assert.deepEqual((await h.row(ref)).proxy, off)
    } else {
      assert.equal(current.networkRef, 'direct')
      assert.deepEqual(current.proxy, choice)
    }
  }
})

test('独立程序换代理保留工作区，过期设置、含认证信息的自动代理及旧客户端误改均被拒绝', async (t) => {
  const h = setup(t)
  const ref = await h.register('自定义', manual('8100'))
  const workspace = mkdtempSync(join(h.data, 'workspace-'))
  h.options.choose = async () => workspace
  await h.edit({ op: 'choose', target: 'workspace' })
  await h.edit({ op: 'workspace', agentRef: ref, path: workspace })
  const before = await h.row(ref)
  const change = { op: 'setProxy', agentRef: ref, revision: before.revision, proxy: auto }
  await h.edit(change)
  assert.equal((await h.call({ ...change, proxy: off })).ok, false)
  const update = {
    op: 'register',
    agentRef: ref,
    kind: 'acp',
    source: 'custom',
    label: '重命名',
    path: before.path,
    args: before.args,
    networkRef: 'direct',
  }
  assert.equal((await h.call({ ...update, networkRef: 'codex' })).ok, false)
  await h.edit(update)
  const current = await h.row(ref)
  assert.deepEqual(current.proxy, auto)
  assert.equal(current.workspace, workspace)
  assert.equal(current.revision, before.revision + 1)
  h.options.desktopProxy.auto = async () => ({ HTTP_PROXY: 'http://name:secret@localhost:8080' })
  const blocked = await h.edit({ op: 'probe', agentRef: ref })
  assert.equal(blocked.agents.find((row) => row.agentRef === ref).status, 'handshakeFailed')
  assert.ok(!JSON.stringify(blocked).includes('secret'))
  assert.equal((await h.call({ op: 'trial', agentRef: ref, text: '不得执行' })).ok, false)
  assert.deepEqual((await h.status()).runs, [])
})

// 真正启动独立的原生 Node 程序，按 ACP 交互。代理端点严格限定回环，绝不解析合成域名。
function acp() {
  const { request } = require('node:http')
  const send = (data) => console.log(JSON.stringify({ jsonrpc: '2.0', ...data }))
  require('node:readline')
    .createInterface({ input: process.stdin })
    .on('line', (line) => {
      const { id, method, params } = JSON.parse(line)
      if (method === 'initialize') {
        send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
      } else if (method === 'session/new') {
        send({ id, result: { sessionId: 'fixture' } })
      } else if (method === 'session/prompt') {
        const { HTTP_PROXY, https_proxy } = process.env
        const address = new URL(HTTP_PROXY)
        if (address.hostname !== '127.0.0.1' || HTTP_PROXY !== https_proxy) {
          process.exit(1)
        }
        const upstream = 'model.invalid'
        const req = request(
          {
            hostname: address.hostname,
            port: address.port,
            headers: { host: upstream },
            path: 'http://' + upstream + '/v1/messages',
            method: 'POST',
          },
          async (res) => {
            let text = ''
            for await (const part of res) {
              text += part
            }
            const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
            send({ method: 'session/update', params: { sessionId: 'fixture', update } })
            send({ id, result: { stopReason: 'end_turn' } })
          }
        )
        req.end(params.prompt[0].text)
      }
    })
}

test(
  '同一程序两个实例并发请求只访问各自代理，重启后仍隔离，改动只失效对应实例',
  { timeout: 45000 },
  async (t) => {
    const h = setup(t)
    const calls = []
    let held
    async function proxy(name) {
      return listen(t, async (req, res) => {
        let body = ''
        for await (const part of req) {
          body += part
        }
        calls.push([name, req.url, body])
        if (!held) {
          held = () => res.end(name)
        } else {
          held()
          res.end(name)
          held = undefined
        }
      })
    }
    const left = await proxy('一号')
    const right = await proxy('二号')
    let detected = right
    h.options.desktopProxy.auto = async () => ({ HTTPS_PROXY: detected })
    const a = await h.register('手动', manual(left))
    const b = await h.register('自动', auto)
    const run = async () => {
      for (const ref of [a, b]) {
        const result = await h.edit({ op: 'probe', agentRef: ref })
        assert.equal(result.agents.find((row) => row.agentRef === ref).status, 'localOnly')
      }
      const count = (await h.status()).runs.length
      await Promise.all(
        [a, b].map((ref, i) => h.edit({ op: 'trial', agentRef: ref, text: '问题' + i }))
      )
      await until(async () => {
        const { runs } = await h.status()
        return runs.length === count + 2 && runs.every((run) => run.state === 'completed')
      })
      assert.deepEqual(calls.splice(0).sort(), [
        ['一号', 'http://model.invalid/v1/messages', '问题0'],
        ['二号', 'http://model.invalid/v1/messages', '问题1'],
      ])
    }
    await run()
    assert.ok(!readFileSync(h.file, 'utf8').includes(left))
    await h.restart()
    assert.deepEqual((await h.row(a)).proxy, manual(left))
    assert.deepEqual((await h.row(b)).proxy, auto)
    await run()
    const row = await h.row(a)
    const untouched = await h.row(b)
    await h.edit({ op: 'setProxy', agentRef: a, revision: row.revision, proxy: off })
    assert.equal((await h.row(a)).status, 'pending')
    assert.deepEqual(await h.row(b), untouched)
    detected = left
    assert.equal((await h.call({ op: 'trial', agentRef: b, text: '失效' })).ok, false)
    assert.equal((await h.row(b)).status, 'changed')
    assert.equal(calls.length, 0)
  }
)

if (process.env.COWORK_TEST_CLAUDE) {
  test(
    '原生 Claude 两个实例并发使用本机网关和回环代理，重启后再次核对',
    { timeout: 65000 },
    async (t) => {
      const h = setup(t)
      const cli = realpathSync(process.env.COWORK_TEST_CLAUDE)
      const program = await createProgramDiscovery()({
        kind: 'claude',
        source: 'cli',
        path: cli,
        networkRef: 'direct',
      })
      assert.equal(
        program.sha256,
        '8cc0c4d1e4eb1dca3b0cc92ab02ee3505de764e023f8c901761c167b72041fb8'
      )
      const calls = []
      const token = 'fixture-' + randomUUID()
      let held
      async function endpoint(kind) {
        return listen(t, async (req, res) => {
          if (
            !req.url.includes('/gateway/v1/messages') ||
            req.headers.authorization !== 'Bearer ' + token
          ) {
            res.writeHead(404).end()
            return
          }
          let body = ''
          for await (const chunk of req) {
            body += chunk
          }
          const turn = body.includes('first-task')
            ? 'first-task'
            : body.includes('other-task')
              ? 'other-task'
              : '?'
          calls.push([kind, turn])
          const answer = () => response(res, 'claude', '已完成')
          if (!held) {
            held = answer
          } else {
            held()
            answer()
            held = undefined
          }
        })
      }
      const direct = await endpoint('direct')
      const proxy = await endpoint('proxy')
      mkdirSync(join(homedir(), '.claude'))
      writeFileSync(
        join(homedir(), '.claude', 'settings.json'),
        JSON.stringify({
          env: { ANTHROPIC_BASE_URL: direct + '/gateway', ANTHROPIC_AUTH_TOKEN: token },
        }),
        { mode: 0o600 }
      )
      const spawn = childProcess.spawn
      t.mock.method(childProcess, 'spawn', (bin, args, options) => {
        if (bin === cli && args.includes('--input-format')) {
          const { HOME, ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, HTTP_PROXY } = options.env
          const probe = HOME === options.cwd && HOME.includes('cowork-agent-probe-')
          if (
            !probe &&
            (HOME === homedir() ||
              ANTHROPIC_BASE_URL !== direct + '/gateway' ||
              ANTHROPIC_AUTH_TOKEN !== token ||
              !['', proxy].includes(HTTP_PROXY))
          ) {
            throw Error('只允许合成凭据和本机回环')
          }
        }
        return spawn(bin, args, options)
      })
      h.options.desktopProxy.auto = async (url) => {
        assert.equal(url, direct)
        return automaticProgramProxy(
          { HTTP_PROXY: proxy, NO_PROXY: '' },
          () => assert.fail('不访问真实系统代理'),
          url
        )
      }
      const a = await h.register('直连', off, cli)
      const b = await h.register('自动', auto, cli)
      for (const repeat of [false, true]) {
        if (repeat) {
          await h.restart()
        }
        for (const agentRef of [a, b]) {
          await h.edit({ op: 'probe', agentRef })
          const row = await h.row(agentRef)
          assert.equal(row.claudeGatewayReady, true)
          assert.ok(!JSON.stringify(row).includes(token))
        }
        await h.edit({ op: 'trial', agentRef: a, text: 'first-task' })
        await h.edit({ op: 'trial', agentRef: b, text: 'other-task' })
        await until(() => calls.length === 2)
        assert.deepEqual(calls.splice(0).sort(), [
          ['direct', 'first-task'],
          ['proxy', 'other-task'],
        ])
        await until(async () => {
          const { runs } = await h.status()
          return runs.length === (repeat ? 4 : 2) && runs.every((run) => run.state === 'completed')
        })
      }
    }
  )
}
