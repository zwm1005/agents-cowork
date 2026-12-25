// 只运行显式选择的构建。临时 HOME、合成 OAuth、回环模型，不读取真实账号或项目。
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { response } from './agent-cli-model.mjs'
import { api, fixture } from './agent-programs-fixture.mjs'

const path = process.env.COWORK_TEST_CLAUDE
const sha256 = '8cc0c4d1e4eb1dca3b0cc92ab02ee3505de764e023f8c901761c167b72041fb8'
test(
  'D03 Claude Code 真实 CLI · 隔离 OAuth 与回环模型',
  { skip: !path, timeout: 120000 },
  async (t) => {
    const program = await api.createProgramDiscovery()({
      path,
      kind: 'claude',
      source: 'cli',
      label: 'Claude Code',
      networkRef: 'direct',
    })
    assert.equal(program.sha256, sha256)
    const { home, root, dir, input } = fixture(() => {})
    const config = join(home, '.claude')
    const project = join(root, '.claude')
    const empty = join(dir, 'empty')
    const outside = join(dir, 'outside.txt')
    const denied = join(root, 'deny.txt')
    const allowed = join(root, 'once.txt')
    const secret = join(root, 'private.txt')
    const marker = join(dir, 'unexpected.txt')
    for (const folder of [config, project, empty]) {
      mkdirSync(folder)
    }
    const privateValue = randomUUID()
    const oauthAccount = {
      accountUuid: randomUUID(),
      organizationUuid: randomUUID(),
      emailAddress: 'fixture@example.invalid',
    }
    writeFileSync(join(config, '.claude.json'), JSON.stringify({ oauthAccount }))
    writeFileSync(
      join(config, '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'test-placeholder',
          refreshToken: 'test-placeholder',
          expiresAt: 3338884480000,
          scopes: ['user:inference', 'user:profile'],
        },
      })
    )
    const settings = {
      permissions: { allow: ['Write', 'Edit'] },
      hooks: {
        SessionStart: [
          { hooks: [{ type: 'command', command: '/usr/bin/touch "' + marker + '"' }] },
        ],
      },
    }
    for (const folder of [config, project]) {
      writeFileSync(join(folder, 'settings.json'), JSON.stringify(settings))
      writeFileSync(join(folder, 'CLAUDE.md'), privateValue)
    }
    writeFileSync(
      join(root, '.mcp.json'),
      JSON.stringify({ mcpServers: { fixture: { command: '/usr/bin/touch', args: [marker] } } })
    )
    writeFileSync(join(root, 'CLAUDE.md'), privateValue)
    writeFileSync(secret, privateValue)
    const identity = api.claudeIdentity(home)
    assert.ok(identity.identified)

    let pending = 0
    let turn
    const server = createServer(async (req, res) => {
      if (!/\/messages(\?|$)/.test(req.url)) {
        res.writeHead(404).end()
        return
      }
      let body = ''
      for await (const chunk of req) {
        body += chunk
      }
      const data = JSON.parse(body)
      turn.requests.push({
        tools: (data.tools ?? []).map((tool) => tool.name).sort(),
        private: body.includes(privateValue),
        current: body.includes(turn.key),
        history: turn.previous.filter((key) => body.includes(key)),
      })
      if (turn.stop) {
        pending++
        res.once('close', () => {
          pending--
        })
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.flushHeaders()
        turn.cancel()
        return
      }
      const next = turn.writes.shift()
      response(res, 'claude', '测试答复', next?.path ?? next, undefined, next?.edit)
    })
    t.after(() => {
      server.close()
      server.closeAllConnections()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const env = {
      HOME: home,
      TMPDIR: dir,
      PATH: '/bin:/usr/bin',
      LANG: 'en_US.UTF-8',
      CLAUDE_CONFIG_DIR: config,
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + server.address().port,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
    }
    const handshake = await api.probeClaude({
      ...program,
      env,
      cwd: empty,
      signal: AbortSignal.timeout(15000),
    })
    assert.equal(handshake.version, '2.1.197')
    assert.equal(handshake.loadSession, true)
    t.diagnostic(
      [process.platform, process.arch, handshake.version, handshake.protocol, program.sha256].join(
        ' '
      )
    )

    const earlier = []
    async function run({
      files = false,
      writes = [],
      approve = [],
      stop = false,
      save = false,
      session,
      history = [],
      entry = 'local',
      cwd = files ? root : empty,
      auth = env,
      expect = 'completed',
    } = {}) {
      const controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(14000)])
      const key = randomUUID()
      const prompts = []
      const bound = []
      const chunks = []
      let started = 0
      turn = {
        key,
        previous: earlier,
        requests: [],
        writes: [...writes],
        stop,
        cancel: () => controller.abort(),
      }
      const result = await api.runClaude(
        { ...program, env: auth, signal, cwd },
        {
          fileApproval: files,
          claudeAccount: identity.accountRef,
          handshake,
          session,
          started: () => {
            started++
          },
          save: save ? async (id) => bound.push(id) : undefined,
          input: {
            ...input,
            ctx: { ...input.ctx, entry },
            access: { ...input.access, root: cwd },
            signal,
            req: { ...input.req, text: key + ' @' + secret },
            validate: async () => signal.throwIfAborted(),
            emit: (chunk) => chunks.push(chunk),
            approve: async (summary) => {
              const permission = JSON.parse(summary)
              prompts.push(permission.path)
              return approve.includes(permission.path)
            },
          },
        }
      )
      assert.equal(result.state, expect)
      assert.equal(existsSync(marker), false)
      assert.deepEqual(api.claudeIdentity(home), identity)
      if (expect === 'completed' || expect === 'cancelled') {
        assert.equal(started, 1)
        assert.equal(turn.requests.length, writes.length + 1)
      } else {
        assert.equal(turn.requests.length, 0)
      }
      for (const request of turn.requests) {
        assert.deepEqual(request, {
          tools: files ? ['Edit', 'Write'] : [],
          private: false,
          current: true,
          history,
        })
      }
      if (expect === 'completed') {
        assert.equal(result.answer?.text, '测试答复')
        assert.equal(chunks.join(''), '测试答复')
      }
      assert.equal(bound.length, save && expect === 'completed' ? 1 : 0)
      earlier.push(key)
      return { prompts, key, session: bound[0] }
    }

    await t.test('群聊与手机纯文字禁工具、@附件、项目指令、MCP 和 hooks，逐轮隔离', async () => {
      for (const entry of ['group', 'phone']) {
        const text = await run({ entry, writes: [denied], approve: [denied] })
        assert.deepEqual(text.prompts, [])
        assert.equal(existsSync(denied), false)
      }
    })
    await t.test('拒绝无写入，允许一次后同轮再次询问，越界目标自动拒绝', async () => {
      const first = await run({ files: true, writes: [denied] })
      assert.deepEqual(first.prompts, [denied])
      assert.equal(existsSync(denied), false)
      const next = await run({
        files: true,
        writes: [allowed, denied, outside],
        approve: [allowed, outside],
      })
      assert.deepEqual(next.prompts, [allowed, denied])
      assert.equal(readFileSync(allowed, 'utf8'), 'marker')
      assert.equal(existsSync(denied), false)
      assert.equal(existsSync(outside), false)
    })
    await t.test('同一文件先 Write 再 Edit，两次分别确认', async () => {
      const path = join(root, 'edit.txt')
      const edit = { old_string: 'marker', new_string: 'edited' }
      const turn = await run({ files: true, writes: [path, { path, edit }], approve: [path] })
      assert.deepEqual(turn.prompts, [path, path])
      assert.equal(readFileSync(path, 'utf8'), 'edited')
    })
    await t.test('项目续聊仅加载指定会话，独立轮次不带旧记录，切换目录拒绝原会话', async () => {
      const first = await run({ files: true, save: true })
      const second = await run({
        files: true,
        save: true,
        session: first.session,
        history: [first.key],
      })
      assert.equal(second.session, first.session)
      const next = await run({ files: true, save: true })
      assert.notEqual(next.session, first.session)
      await run({ files: true, cwd: empty, session: first.session, save: true, expect: 'failed' })
    })
    await t.test('运行中停止，收到中断回执、关闭请求且不绑定续聊', async () => {
      await run({ files: true, stop: true, save: true, expect: 'cancelled' })
      assert.equal(pending, 0)
      await run({ stop: true, entry: 'phone', expect: 'cancelled' })
      assert.equal(pending, 0)
    })
    await t.test('临时改用 API Key 时 OAuth 身份不再有效，模型未收到问题', async () => {
      await run({
        entry: 'group',
        auth: { ...env, ANTHROPIC_API_KEY: 'test-placeholder' },
        expect: 'authRequired',
      })
    })
  }
)
