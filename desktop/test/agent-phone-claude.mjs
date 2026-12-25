import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'
import { response } from './agent-cli-model.mjs'
import { until } from './agent-fixture.mjs'

const buildSha = '8cc0c4d1e4eb1dca3b0cc92ab02ee3505de764e023f8c901761c167b72041fb8'

// 只模拟 CLI 的 stdio 回执，不访问网络。执行记录只保存环境摘要，用来确认路由由驱动实际传入。
function claudeCli(log) {
  const { createHash, randomUUID } = require('node:crypto')
  const { appendFileSync } = require('node:fs')
  const args = process.argv.slice(2)
  const send = (value) => console.log(JSON.stringify(value))
  if (args.includes('--version')) {
    return console.log('2.1.197 (Claude Code)')
  }
  if (args.includes('--help')) {
    return console.log(
      '--input-format --output-format --include-partial-messages --setting-sources --strict-mcp-config --tools --no-session-persistence --safe-mode --resume --disable-slash-commands --permission-mode --disallowedTools --settings'
    )
  }
  const { HOME, ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN } = process.env
  const authenticated = !!ANTHROPIC_BASE_URL && !!ANTHROPIC_AUTH_TOKEN
  const apiProvider = 'firstParty'
  if (args.includes('status')) {
    return send({ loggedIn: authenticated, authMethod: 'oauth_token', apiProvider })
  }
  const account = authenticated ? { tokenSource: 'ANTHROPIC_AUTH_TOKEN', apiProvider } : {}
  const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : ''
  const session_id = resume || randomUUID()
  require('node:readline')
    .createInterface({ input: process.stdin })
    .on('line', (raw) => {
      const cmd = JSON.parse(raw)
      if (cmd.type === 'control_request') {
        send({
          type: 'control_response',
          response: { subtype: 'success', request_id: cmd.request_id, response: { account } },
        })
        if (cmd.request.subtype === 'interrupt') {
          send({ type: 'result', session_id, is_error: true })
        }
        return
      }
      if (cmd.type !== 'user' || cmd.session_id !== resume || !authenticated) {
        process.exit(1)
      }
      const text = cmd.message.content[0].text
      const tools = args[args.indexOf('--tools') + 1].split(',').filter(Boolean)
      send({
        type: 'system',
        subtype: 'init',
        session_id,
        cwd: process.cwd(),
        tools,
        permissionMode: 'default',
        apiKeySource: 'none',
        mcp_servers: [],
        plugins: [],
        skills: [],
        slash_commands: [],
      })
      const route = createHash('sha256')
        .update(JSON.stringify([ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN]))
        .digest('hex')
      appendFileSync(
        log,
        JSON.stringify({ text, route, session_id, home: HOME, resume, tools }) + '\n'
      )
      if (text !== '等待取消') {
        send({
          type: 'result',
          subtype: 'success',
          session_id,
          is_error: false,
          result: '已收到' + text,
        })
      }
    })
}

function digest(base, token) {
  return createHash('sha256')
    .update(JSON.stringify([base, token]))
    .digest('hex')
}

async function gateway(t, cli, token, data) {
  const turns = []
  const server = createServer(async (req, res) => {
    const path = req.url.split('?')[0]
    if (!path.endsWith('/v1/messages') || req.headers.authorization !== 'Bearer ' + token) {
      return res.writeHead(404).end()
    }
    let body = ''
    for await (const part of req) {
      body += part
    }
    const text = ['等待取消', '试运行', '手机续聊', '手机首轮', '重新授权'].find((q) =>
      body.includes(q)
    )
    const route = digest(origin + path.slice(0, -'/v1/messages'.length), token)
    const tools = (JSON.parse(body).tools ?? []).map((tool) => tool.name).sort()
    turns.push({ ...launch, text, route, tools, history: body.includes('手机首轮') })
    if (text !== '等待取消') {
      response(res, 'claude', '已收到' + text)
    }
  })
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const base = origin + '/' + randomUUID()
  // 不改启动参数。只准隔离的空目录握手及配置正确的本地模型请求。
  let launch
  const spawn = childProcess.spawn
  t.mock.method(childProcess, 'spawn', (bin, args, opts) => {
    if (bin === cli && args.includes('--input-format')) {
      const { HOME, ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, CLAUDE_CONFIG_DIR } = opts.env
      const probe = HOME === opts.cwd && HOME.includes('cowork-agent-probe-') && !ANTHROPIC_BASE_URL
      if (!probe) {
        if (
          !HOME ||
          HOME === data ||
          CLAUDE_CONFIG_DIR !== join(HOME, '.claude') ||
          ![base, base + '/other'].includes(ANTHROPIC_BASE_URL) ||
          ANTHROPIC_AUTH_TOKEN !== token
        ) {
          throw Error('实际 CLI 必须使用隔离目录与测试回环网关')
        }
        launch = {
          home: HOME,
          resume: args.includes('--resume') ? args[args.indexOf('--resume') + 1] : '',
        }
      }
    }
    return spawn(bin, args, opts)
  })
  return { base, calls: () => turns }
}

async function waitNative(predicate) {
  const deadline = Date.now() + 15000
  do {
    const answer = await predicate()
    if (answer) {
      return answer
    }
    await delay(50)
  } while (Date.now() < deadline)
  throw Error('等待原生 CLI 处理超时')
}

async function desktop(data, cli) {
  const outfile = join(data, 'desktop.cjs')
  await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `export {createDesktopAgents} from './src/agents/desktop-host'
        export {createProgramDiscovery} from './src/agents/discovery'`,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    outfile,
    // 仅在独立测试包里将指定的脚本视为已验证原生程序。保留注册、身份复核、握手和权限判断。
    plugins: !cli
      ? []
      : [
          {
            name: 'fixture-claude',
            setup(b) {
              b.onResolve({ filter: /^\.\.?\/discovery$/ }, () => ({
                path: 'discovery',
                namespace: 'fixture',
              }))
              b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
                resolveDir: process.cwd(),
                contents: `
            export * from './src/agents/discovery'
            import { createProgramDiscovery as create } from './src/agents/discovery'
            export function createProgramDiscovery(options) {
              const discover = create(options)
              const script = create({ dsh: async () => ${JSON.stringify(cli)} })
              return async def => {
                if (def.kind === 'claude' && def.source === 'cli' && def.path === ${JSON.stringify(cli)}) {
                  const program = await script({kind: 'dsh', source: 'desktop'})
                  return {...program, sha256: '${buildSha}'}
                }
                return discover(def)
              }
            }`,
              }))
            },
          },
        ],
  })
  return createRequire(import.meta.url)(outfile)
}

export async function phoneClaude(
  t,
  { phoneHost, bindDevice, cipher, phoneWorkspaces, list },
  native
) {
  const { home, folder, admin, launch } = await phoneHost(t)
  const data = realpathSync(home)
  const root = join(data, 'workspace')
  const cli = native ? realpathSync(native) : join(data, 'claude.cjs')
  const wait = native ? waitNative : until
  const log = join(data, 'turns.jsonl')
  const settings = join(data, '.claude', 'settings.json')
  mkdirSync(root)
  mkdirSync(join(data, '.claude'))
  if (!native) {
    writeFileSync(log, '')
    writeFileSync(
      cli,
      '#!' + process.execPath + '\n(' + claudeCli.toString() + ')(' + JSON.stringify(log) + ')\n',
      { mode: 0o700 }
    )
  }
  const token = 'fixture-' + randomUUID()
  const model = native ? await gateway(t, cli, token, data) : undefined
  const calls =
    model?.calls ??
    (() =>
      readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)))
  const secrets = []
  function configure(base, token) {
    secrets.push(base, token)
    const env = { ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: token }
    writeFileSync(settings, JSON.stringify({ env }), { mode: 0o600 })
    return digest(base, token)
  }
  const base = model?.base ?? 'http://127.0.0.1:12345/' + randomUUID()
  const firstRoute = configure(base, token)
  // 即使开发机设过同名环境变量，也只使用隔离 HOME 的测试配置。
  const anthropic = Object.keys(process.env).filter(
    (key) => key.startsWith('ANTHROPIC_') || key.startsWith('CLAUDE_')
  )
  for (const key of ['HOME', ...anthropic]) {
    const original = process.env[key]
    t.after(() => {
      if (original === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = original
      }
    })
    delete process.env[key]
  }
  process.env.HOME = data
  assert.equal(homedir(), data)
  const { createDesktopAgents, createProgramDiscovery } = await desktop(
    data,
    native ? undefined : cli
  )
  const definition = {
    kind: 'claude',
    source: 'cli',
    path: cli,
    label: 'Claude CLI',
    networkRef: 'direct',
  }
  if (native) {
    const actual = await createProgramDiscovery()(definition)
    assert.equal(actual.sha256, buildSha, '原生 Claude 构建不匹配，不启动测试')
  }
  const unexpected = () => assert.fail('不能访问其他 Agent')
  const host = createDesktopAgents({
    data,
    codec: () => cipher,
    principal: 'computer',
    codexHome: data,
    locateCodex: unexpected,
    localDsh: unexpected,
    network: unexpected,
    history: {},
    rooms: { list: () => [] },
    write: writeFileSync,
    enabled: () => true,
    connected: () => false,
    invalidate() {},
    accepted() {},
    changed() {},
    confirm: async () => true,
    choose: async (target) => (target === 'program' ? cli : root),
    workspaces: phoneWorkspaces(folder),
  })
  t.after(() => host.close())
  const managed = launch('desktop')
  host.phones.attach(managed.child)
  const send = await managed.connect()
  const { id, boundAt } = await bindDevice(admin, send)
  async function request(input = {}) {
    const reply = await send('agents', { ...list, ...input })
    const raw = JSON.stringify(reply)
    for (const item of [
      ...secrets,
      data,
      ...calls()
        .map((c) => c.session_id ?? c.resume)
        .filter(Boolean),
    ]) {
      assert.ok(!raw.includes(item), '手机响应不得暴露网关、密钥、本机路径或原生会话')
    }
    return reply
  }
  async function edit(command) {
    const result = await host.call(command)
    assert.ok(
      secrets.every((s) => !JSON.stringify(result).includes(s)),
      '桌面管理响应不得暴露网关凭据'
    )
    assert.equal(result.ok, true, result.error)
    return result.state
  }
  const status = () => edit({ op: 'status' })
  await edit({ op: 'choose', target: 'program' })
  const registered = await edit({ op: 'register', ...definition })
  const { agentRef } = registered.agents.find((row) => row.kind === 'claude')
  await edit({ op: 'choose', target: 'workspace' })
  await edit({ op: 'workspace', agentRef, path: root })
  const agent = (state) => state.agents.find((row) => row.agentRef === agentRef)
  async function startTrial(text) {
    const { runs } = await edit({ op: 'trial', agentRef, text })
    const current = runs.find((row) => row.entry === 'local' && row.agentRef === agentRef)
    assert.ok(current)
    return current.runId
  }
  // 驱动先更新验证标志，等当前任务写入终态之后，才可再试运行或重新检测。
  async function finishTrial(runId, expected) {
    const state = await wait(async () => {
      const current = await status()
      const run = current.runs.find((row) => row.runId === runId)
      assert.ok(run)
      if (run.canCancel) {
        return
      }
      assert.equal(run.state, expected)
      return current
    })
    return agent(state).qualification
  }
  async function qualify() {
    const before = agent(await edit({ op: 'probe', agentRef }))
    assert.equal(before.status, 'localOnly')
    assert.equal(before.version, '2.1.197')
    assert.equal(before.claudeRoute, 'gateway')
    assert.equal(before.claudeGatewayReady, true)
    assert.equal(before.canDelegate, false)
    assert.deepEqual(before.qualification, { text: false, stop: false })
    const count = calls().length
    const first = await startTrial('试运行')
    assert.equal((await finishTrial(first, 'completed')).text, true)
    const second = await startTrial('等待取消')
    await wait(() => calls().length === count + 2)
    await edit({ op: 'cancel', runId: second })
    assert.equal((await finishTrial(second, 'cancelled')).stop, true)
    const ready = agent(await edit({ op: 'probe', agentRef }))
    assert.equal(ready.canDelegate, true)
    const enabled = await edit({
      op: 'projectMode',
      agentRef,
      enabled: true,
      revision: ready.revision,
    })
    assert.equal(agent(enabled).qualification.project, true)
    const { targetId } = enabled.phone.targets.find((row) => row.agentRef === agentRef)
    const ungranted = await request()
    assert.deepEqual(ungranted.items, [])
    assert.equal(
      (await request(start({ targetId, epoch: ungranted.epoch }, '未授权'))).error,
      'denied'
    )
    const device = enabled.phone.devices.find((row) => row.id === id)
    assert.deepEqual(device.grants, [])
    await edit({
      op: 'phoneGrant',
      update: { id, boundAt, revision: device.revision, grants: [{ targetId, mode: 'execute' }] },
    })
    const { items, epoch } = await request()
    assert.equal(items[0].targetId, targetId)
    assert.equal(items[0].mode, 'execute')
    return { epoch, targetId }
  }
  const start = (target, text, resumeTicket) => ({
    ...target,
    action: 'start',
    ticket: randomUUID(),
    text,
    resumeTicket,
  })
  async function run(input) {
    assert.equal((await request(input)).error, undefined)
    const completed = await wait(async () => {
      const { job } = await request()
      return job?.ticket === input.ticket && job.state === 'completed' && job
    })
    assert.equal(completed.text, '已收到' + input.text)
    assert.equal(completed.canResume, true)
    return completed.ticket
  }
  async function stale(target, ticket) {
    const old = start(target, '旧续聊', ticket)
    assert.equal((await request(old)).error, 'expired')
    const fresh = await request()
    assert.deepEqual(fresh.items, [])
    assert.equal(fresh.job, undefined)
    assert.equal(
      (await request(start({ ...target, epoch: fresh.epoch }, '旧授权'))).error,
      'denied'
    )
  }
  const first = await qualify()
  const ticket = await run(start(first, '手机首轮'))
  const follow = await run(start(first, '手机续聊', ticket))
  const secondBase = base + '/other'
  const secondRoute = configure(secondBase, token)
  await stale(first, follow)
  const second = await qualify()
  assert.notEqual(second.targetId, first.targetId)
  assert.equal((await request(start(second, '跨路由续聊', follow))).error, 'expired')
  assert.equal((await request({ ...second, action: 'view' })).last, undefined)
  const fresh = await run(start(second, '重新授权'))
  configure(secondBase, 'rotated-' + randomUUID())
  await stale(second, fresh)
  const turns = calls()
  assert.deepEqual(
    turns.map((c) => c.text),
    ['试运行', '等待取消', '手机首轮', '手机续聊', '试运行', '等待取消', '重新授权']
  )
  assert.ok(turns.every((c) => c.home && c.home !== data))
  assert.ok(turns.slice(0, 4).every((c) => c.route === firstRoute))
  assert.ok(turns.slice(4).every((c) => c.route === secondRoute))
  if (native) {
    assert.ok(turns[3].resume && turns[3].history)
    assert.equal(turns[6].history, false)
  } else {
    assert.equal(turns[3].resume, turns[2].session_id)
  }
  assert.equal(turns[3].home, turns[2].home)
  assert.equal(turns[6].resume, '')
  assert.notEqual(turns[6].home, turns[2].home)
  assert.deepEqual(turns[2].tools, ['Edit', 'Write'])
}
