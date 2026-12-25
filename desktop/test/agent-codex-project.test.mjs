import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSync } from 'esbuild'
import { response } from './agent-cli-model.mjs'

const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'cowork-codex-tests-')))
after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 3 }))
const outfile = join(temp, 'codex.cjs')
buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: [
      'discovery',
      'registry',
      'adapters/programs',
      'adapters/codex',
      'adapters/codex-files',
    ]
      .map((name) => "export * from './src/agents/" + name + "'")
      .join('\n'),
  },
  platform: 'node',
  bundle: true,
  target: 'node22',
  outfile,
})
const api = createRequire(import.meta.url)(outfile)
const agentRef = 'independent-codex'
const workspaceRef = 'workspace'
const features = ['start', 'approval', 'cancel', 'resume']
function request(root, approve = async () => false) {
  return {
    runId: randomUUID(),
    signal: AbortSignal.timeout(15000),
    validate: async () => {},
    emit() {},
    ctx: { entry: 'group', principal: 'caller', scopeId: 'team', grantRevision: 1 },
    access: {
      mode: 'local',
      identity: 'confirmed',
      agent: { kind: 'codex', agentRef, features, label: 'Codex CLI' },
      allowed: features,
      workspaceRef,
      root,
    },
    req: { agentRef, workspaceRef, target: 'local', requestId: randomUUID(), text: randomUUID() },
    approve,
  }
}

test('独立项目须显式启用并有审批权限，手机不能借用桌面入口，未绑定会话禁止启动', async () => {
  let started = 0
  const adapter = (project) =>
    api.createCodexProgramAdapter({
      agentRef,
      home: temp,
      project,
      locate: async () => {
        started++
        throw Error('不应启动')
      },
      network: async () => ({}),
    })
  const input = request(temp)
  input.ctx.entry = 'phone'
  assert.equal((await adapter(false).run(input)).state, 'rejected')
  input.access.allowed = ['start']
  assert.equal((await adapter(true).run(input)).state, 'rejected')
  input.access.allowed = features
  input.req.sessionRef = 'unknown'
  assert.equal((await adapter(true).run(input)).state, 'rejected')
  assert.equal(started, 0)
})

test('逐次审批绑定文本、实际文件及父目录，拒绝越界路径、链接、凭据与撤权', async () => {
  const root = mkdtempSync(join(temp, 'files-'))
  const file = join(root, 'a.txt')
  const target = join(temp, 'outside.txt')
  writeFileSync(file, 'original')
  writeFileSync(target, 'private')
  let approvals = 0
  const input = request(root, async () => {
    approvals++
    return true
  })
  const write = async (path, content = 'ok') =>
    api.codexFile(input, 'cowork_write_file', { path, content }, input.signal, () => {})
  if (process.platform !== 'win32') {
    symlinkSync(target, join(root, 'link'))
    symlinkSync(temp, join(root, 'alias'))
    linkSync(target, join(root, 'hard'))
    for (const path of ['link', 'alias/outside.txt', 'hard']) {
      await assert.rejects(write(path))
    }
  }
  for (const path of [
    '../outside.txt',
    target,
    '.env',
    '.git/config',
    'a\\b',
    'dir/../x',
    '\u202ename',
  ]) {
    assert.equal(await write(path), undefined)
  }
  for (const text of ['password=secret', 'x'.repeat(8192), 'abc\x00def']) {
    assert.equal(await write('a.txt', text), undefined)
  }
  assert.equal(approvals, 0)
  assert.equal(readFileSync(target, 'utf8'), 'private')
  assert.equal(await write('a.txt'), '已写入')
  assert.equal(readFileSync(file, 'utf8'), 'ok')
  assert.equal(approvals, 1)
  input.approve = async () => {
    renameSync(file, file + '.bak')
    writeFileSync(file, 'replaced')
    return true
  }
  assert.equal(await write('a.txt'), undefined)
  assert.equal(readFileSync(file, 'utf8'), 'replaced')
  const nested = join(root, 'src')
  mkdirSync(nested)
  input.approve = async () => {
    renameSync(nested, nested + '.bak')
    mkdirSync(nested)
    return true
  }
  assert.equal(await write('src/new.txt'), undefined)
  assert.equal(existsSync(join(nested, 'new.txt')), false)
  input.approve = async () => {
    input.validate = async () => {
      throw Error('已撤权')
    }
    return true
  }
  await assert.rejects(write('new.txt'), /已撤权/)
  assert.equal(existsSync(join(root, 'new.txt')), false)
})

function invoke(res, name, args) {
  const id = 'msg_' + randomUUID()
  const item = {
    type: 'function_call',
    id,
    call_id: 'call_' + randomUUID(),
    name,
    arguments: JSON.stringify(args),
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  function send(type, body) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...body }) + '\n\n')
  }
  send('response.created', { response: { id } })
  send('response.output_item.added', { item: { ...item, arguments: '' }, output_index: 0 })
  send('response.output_item.done', { item, output_index: 0 })
  send('response.completed', { response: { id, status: 'completed', output: [item] } })
  res.end()
}

const path = process.env.COWORK_TEST_CODEX
if (path) {
  test(
    '真实独立 Codex CLI · 空目录隔离、文件审批、原生续聊、手机授权及取消',
    { timeout: 120000 },
    async (t) => {
      const definition = {
        kind: 'codex',
        source: 'cli',
        label: 'Codex CLI',
        networkRef: 'direct',
        path,
      }
      const program = await api.createProgramDiscovery()(definition)
      t.diagnostic([process.platform, process.arch, 'Codex CLI SHA-256', program.sha256].join(' '))
      const home = mkdtempSync(join(temp, 'account-'))
      const root = mkdtempSync(join(temp, 'project-'))
      const privateFile = join(temp, 'private.txt')
      const file = join(root, 'test.txt')
      const sentinel = 'private-marker-' + randomUUID()
      writeFileSync(privateFile, sentinel)
      writeFileSync(join(home, 'AGENTS.md'), sentinel)
      const skill = join(home, 'skills', 'private_test')
      mkdirSync(skill, { recursive: true })
      writeFileSync(
        join(skill, 'SKILL.md'),
        '---\nname: private_test\ndescription: example\n---\n' + sentinel
      )
      const bodies = []
      let plan = []
      const server = createServer(async (req, res) => {
        if (req.url !== '/v1/responses') {
          res.writeHead(404).end()
          return
        }
        let body = ''
        for await (const data of req) {
          body += data
        }
        bodies.push(body)
        const next = plan.shift()
        if (!next || body.includes(sentinel)) {
          res.writeHead(400).end()
          return
        }
        next(res)
      })
      t.after(() => {
        server.close()
        server.closeAllConnections()
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const url = 'http://127.0.0.1:' + server.address().port
      const hook = join(temp, 'mcp-started')
      writeFileSync(join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'test-placeholder' }))
      writeFileSync(
        join(home, 'config.toml'),
        [
          'model_provider="mock"',
          'model="gpt-5.4"',
          '[model_providers.mock]',
          'name="Mock"',
          'wire_api="responses"',
          'base_url="' + url + '/v1"',
          '[mcp_servers.forbidden]',
          'command="/usr/bin/touch"',
          'args=[' + JSON.stringify(hook) + ']',
        ].join('\n')
      )
      const earlier = process.env.HOME
      process.env.HOME = home
      t.after(() => {
        if (earlier === undefined) {
          delete process.env.HOME
        } else {
          process.env.HOME = earlier
        }
      })
      const saved = []
      const owner = { entry: 'local', principal: 'owner', scopeId: 'settings', grantRevision: 1 }
      const programs = api.createProgramDrivers({
        codexHome: home,
        resolve: (ctx, ref) => registry.resolve(ctx, ref),
        textWorkspace: () => root,
        session: async (_, ref) => saved[Number(ref)],
        completed: async (_, target) => saved.push(target),
      })
      const registry = api.createAgentRegistry({
        drivers: programs.drivers,
        authorizeSettings: () => true,
        confirm: async () => true,
      })
      const ref = registry.settings.register(owner, {
        ...definition,
        path: program.executable,
      }).agentRef
      const probe = () => registry.settings.probe(owner, ref)
      assert.equal((await probe()).status, 'localOnly')
      assert.throws(() => programs.projectMode(ref, true))
      const cli = {
        async run(input) {
          const agent = await registry.resolve(input.ctx, ref)
          assert.ok(agent)
          return programs.run({
            ...input,
            req: { ...input.req, agentRef: ref },
            access: { ...input.access, agent },
          })
        },
      }
      const done = (res) => response(res, 'codex', '测试完成')
      const write = (res) =>
        invoke(res, 'cowork_write_file', { path: 'test.txt', content: 'marker' })
      const prompt = '@' + privateFile + ' $private_test'
      const text = request(root)
      text.ctx = owner
      text.req.text = prompt
      plan = [done]
      assert.equal((await cli.run(text)).state, 'completed')
      assert.equal(bodies.length, 1)
      assert.deepEqual(JSON.parse(bodies[0]).tools ?? [], [])
      assert.equal(bodies[0].includes(sentinel), false)
      assert.throws(() => programs.projectMode(ref, true))
      const stop = new AbortController()
      plan = [
        (res) => {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.flushHeaders()
          stop.abort()
        },
      ]
      assert.equal(
        (await cli.run({ ...text, signal: AbortSignal.any([text.signal, stop.signal]) })).state,
        'cancelled'
      )
      assert.deepEqual((await probe()).features.sort(), ['cancel', 'start'])
      programs.projectMode(ref, true)
      assert.deepEqual((await probe()).features.sort(), ['approval', 'cancel', 'resume', 'start'])
      t.diagnostic(
        '受信构建 ' + programs.details(ref).version + ' 完成文字与停止验证，复检并显式切换项目模式'
      )
      writeFileSync(join(root, 'private.txt'), sentinel)
      const prompts = []
      plan = [write]
      const denied = request(root, async (summary) => {
        prompts.push(summary)
        return false
      })
      denied.req.text = prompt
      assert.equal((await cli.run(denied)).state, 'rejected')
      assert.equal(prompts.length, 1)
      assert.equal(existsSync(file), false)
      assert.deepEqual(saved, [])
      const tools = JSON.parse(bodies.at(-1)).tools.map((tool) => tool.name)
      t.diagnostic('项目工具 ' + JSON.stringify(tools))
      assert.ok(tools.includes('cowork_write_file') && tools.includes('cowork_read_file'))
      assert.ok(
        tools.every((tool) =>
          ['message_user', 'cowork_write_file', 'cowork_read_file'].includes(tool)
        )
      )
      plan = [write, done]
      const accepted = request(root, async (summary) => {
        prompts.push(summary)
        return true
      })
      assert.equal((await cli.run(accepted)).answer?.text, '测试完成')
      assert.equal(prompts.length, 2)
      assert.equal(JSON.parse(prompts[1]).path, file)
      assert.equal(JSON.parse(prompts[1]).content, 'marker')
      assert.equal(readFileSync(file, 'utf8'), 'marker')
      assert.equal(saved.length, 1)
      plan = [(res) => invoke(res, 'cowork_read_file', { path: 'test.txt' }), done]
      const more = request(root, async (summary) => {
        prompts.push(summary)
        return true
      })
      more.req.sessionRef = '0'
      assert.equal((await cli.run(more)).answer?.text, '测试完成')
      assert.equal(prompts.length, 3)
      assert.match(prompts.at(-1), /读取文件/)
      assert.equal(saved[0].threadId, saved[1].threadId)
      assert.notEqual(saved[0].turnId, saved[1].turnId)
      assert.ok(bodies.at(-1).includes(accepted.req.text))
      assert.ok(bodies.at(-1).includes(more.req.text))
      assert.ok(
        JSON.parse(bodies.at(-1)).input.some(
          (item) => item.type === 'function_call_output' && item.output === 'marker'
        )
      )
      const count = bodies.length
      assert.equal((await cli.run(more)).state, 'rejected')
      more.req.sessionRef = '1'
      more.ctx.principal = 'other'
      assert.equal((await cli.run(more)).state, 'rejected')
      assert.equal(bodies.length, count)
      t.diagnostic('拒绝未落盘，写入与读取分别审批，恢复同一线程并拒绝旧末轮、跨成员续聊')
      const persistentPhone = request(root, async (summary) => {
        prompts.push(summary)
        return true
      })
      persistentPhone.ctx.entry = 'phone'
      plan = [(res) => invoke(res, 'cowork_write_file', { path: 'test.txt', content: 'new' }), done]
      assert.equal((await cli.run(persistentPhone)).state, 'completed')
      assert.notEqual(saved[2].threadId, saved[0].threadId)
      assert.equal(readFileSync(file, 'utf8'), 'new')
      assert.equal(bodies.at(-1).includes(accepted.req.text), false)
      const phoneFollow = request(root)
      phoneFollow.ctx.entry = 'phone'
      phoneFollow.req.sessionRef = '2'
      plan = [done]
      assert.equal((await cli.run(phoneFollow)).state, 'completed')
      assert.equal(saved[3].threadId, saved[2].threadId)
      assert.ok(bodies.at(-1).includes(persistentPhone.req.text))
      assert.equal(prompts.length, 4)
      const phone = request(root, async (summary) => {
        prompts.push(summary)
        return false
      })
      phone.ctx.entry = 'phone'
      phone.access.allowed = ['start', 'cancel', 'approval']
      plan = [write]
      assert.equal((await cli.run(phone)).state, 'rejected')
      assert.equal(prompts.length, 5)
      assert.equal(saved.length, 4)
      assert.equal(readFileSync(file, 'utf8'), 'new')
      assert.equal(bodies.at(-1).includes(accepted.req.text), false)
      plan = [(res) => response(res, 'codex', '', join(root, 'command.txt')), done]
      await cli.run(phone)
      assert.equal(existsSync(join(root, 'command.txt')), false)
      assert.equal(prompts.length, 5)
      const ctl = new AbortController()
      phone.signal = AbortSignal.any([ctl.signal, AbortSignal.timeout(10000)])
      phone.approve = async () => {
        ctl.abort()
        return true
      }
      plan = [(res) => invoke(res, 'cowork_write_file', { path: 'cancelled.txt', content: 'no' })]
      assert.equal((await cli.run(phone)).state, 'cancelled')
      programs.projectMode(ref, false)
      assert.deepEqual((await probe()).features.sort(), ['cancel', 'start'])
      assert.equal((await cli.run(phoneFollow)).state, 'rejected')
      assert.deepEqual(readdirSync(root).sort(), ['private.txt', 'test.txt'])
      assert.equal(existsSync(hook), false)
      assert.equal(
        bodies.some((body) => body.includes(sentinel)),
        false
      )
      t.diagnostic(
        '手机独立审批与续聊、取消未写入，切回文字后拒绝续聊，未启动 MCP，未展开 @文件、$skill 或全局指令，回环请求 ' +
          bodies.length
      )
    }
  )
}
