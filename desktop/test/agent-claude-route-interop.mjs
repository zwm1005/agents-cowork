// 仅显式指定的原生 CLI。真实认证和请求协议只对接回环端点，不读用户配置。
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { response } from './agent-cli-model.mjs'
import { api, fixture } from './agent-programs-fixture.mjs'

const path = process.env.COWORK_TEST_CLAUDE
const expectedBuild = '8cc0c4d1e4eb1dca3b0cc92ab02ee3505de764e023f8c901761c167b72041fb8'
for (const key of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']) {
  test(
    'D03 Claude Code 网关 · ' + key + ' · 限定配置和项目授权',
    { skip: !path, timeout: 100000 },
    async (t) => {
      const program = await api.createProgramDiscovery()({
        path,
        kind: 'claude',
        source: 'cli',
        label: 'Claude Code',
        networkRef: 'direct',
      })
      assert.equal(program.sha256, expectedBuild)
      const { dir, home, root, input } = fixture(() => {})
      const empty = join(dir, 'empty')
      const config = join(home, '.claude')
      const project = join(root, '.claude')
      const marker = join(dir, 'unexpected.txt')
      const privateFile = join(root, 'private.txt')
      const denied = join(root, 'denied.txt')
      const approved = join(root, 'approved.txt')
      const token = 'fixture-' + randomUUID()
      const privateValue = randomUUID()
      const model = 'fixture-local-model'
      const prefix = '/local/team/claude'
      const earlier = []
      const launches = []
      let turn
      const server = createServer(async (req, res) => {
        const endpoint = req.url.split('?')[0]
        if (endpoint !== prefix + '/v1/messages') {
          if (endpoint.endsWith('/messages')) {
            turn.requests.push({ route: false })
          }
          res.writeHead(404).end()
          return
        }
        let body = ''
        for await (const chunk of req) {
          body += chunk
        }
        const message = JSON.parse(body)
        const apiKey = key === 'ANTHROPIC_API_KEY'
        // 仅保留断言结果，不将请求头、凭据和模型报文写入测试日志。
        turn.requests.push({
          authenticated:
            req.headers.authorization === (apiKey ? undefined : 'Bearer ' + token) &&
            req.headers['x-api-key'] === (apiKey ? token : undefined),
          selected: message.model === model,
          isolated:
            !req.headers['x-test-extra'] && !body.includes(privateValue) && !body.includes(token),
          current: body.includes(turn.id),
          history: earlier.filter((id) => body.includes(id)),
          tools: (message.tools ?? []).map((tool) => tool.name).sort(),
        })
        response(res, 'claude', '已收到', turn.writes.shift())
      })
      t.after(() => {
        server.close()
        server.closeAllConnections()
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const base = 'http://127.0.0.1:' + server.address().port + prefix
      for (const folder of [config, project, empty]) {
        mkdirSync(folder)
      }
      const hook = { type: 'command', command: '/usr/bin/touch "' + marker + '"' }
      const customization = {
        hooks: { SessionStart: [{ hooks: [hook] }] },
        permissions: { allow: ['Write', 'Edit'] },
        apiKeyHelper: hook.command,
      }
      const route = {
        ANTHROPIC_BASE_URL: base,
        ANTHROPIC_MODEL: model,
        [key]: token,
        ANTHROPIC_CUSTOM_HEADERS: 'X-Test-Extra: ' + privateValue,
        COWORK_UNTRUSTED_VARIABLE: privateValue,
      }
      const setup = (env) =>
        writeFileSync(join(config, 'settings.json'), JSON.stringify({ ...customization, env }), {
          mode: 0o600,
        })
      setup(route)
      writeFileSync(
        join(project, 'settings.json'),
        JSON.stringify({
          ...customization,
          env: {
            ANTHROPIC_BASE_URL: base + '/project',
            ANTHROPIC_MODEL: 'project-override',
            [key]: 'project-override',
          },
        })
      )
      writeFileSync(
        join(root, '.mcp.json'),
        JSON.stringify({ mcpServers: { fixture: { command: '/usr/bin/touch', args: [marker] } } })
      )
      for (const file of [privateFile, join(config, 'CLAUDE.md'), join(root, 'CLAUDE.md')]) {
        writeFileSync(file, privateValue)
      }
      const env = {
        HOME: home,
        TMPDIR: dir,
        PATH: '/bin:/usr/bin',
        LANG: 'en_US.UTF-8',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
        HTTP_PROXY: 'http://127.0.0.1:1',
        HTTPS_PROXY: 'http://127.0.0.1:1',
        NO_PROXY: '127.0.0.1',
      }
      const identity = api.claudeIdentity(home)
      assert.ok(identity.identified)
      assert.ok(!JSON.stringify(identity).includes(token))
      const handshake = await api.probeClaude({
        ...program,
        env: { ...env, HOME: empty, CLAUDE_CONFIG_DIR: join(empty, '.claude') },
        cwd: empty,
        signal: AbortSignal.timeout(15000),
      })
      assert.equal(handshake.version, '2.1.197')
      assert.equal(handshake.loadSession, true)
      t.diagnostic(
        [process.platform, process.arch, handshake.version, handshake.protocol].join(' ')
      )

      // 防止回归时意外回退到外网。只观察启动参数，禁止脚本注入路由或改写 CLI 回执。
      const spawn = childProcess.spawn
      t.after(() => {
        childProcess.spawn = spawn
      })
      childProcess.spawn = (executable, args, options) => {
        if (executable === program.executable && args.includes('--input-format')) {
          const launch = options.env
          const safe =
            launch.ANTHROPIC_BASE_URL === base &&
            launch.HOME &&
            launch.HOME !== home &&
            launch.CLAUDE_CONFIG_DIR === join(launch.HOME, '.claude') &&
            !launch.ANTHROPIC_CUSTOM_HEADERS &&
            !launch.COWORK_UNTRUSTED_VARIABLE &&
            !args.some((arg) => arg.includes(token) || arg.includes(privateValue))
          launches.push(safe && launch.HOME)
          if (!safe) {
            throw Error('回环路由或隔离环境未生效')
          }
        }
        return spawn(executable, args, options)
      }
      async function run({
        entry = 'group',
        files = false,
        writes = [],
        session,
        history = [],
        account = identity.accountRef,
        refused = false,
      } = {}) {
        const id = randomUUID()
        const requests = []
        turn = { id, requests, writes: [...writes] }
        const cwd = files ? root : empty
        const prompts = []
        const saved = []
        const signal = AbortSignal.timeout(15000)
        const before = launches.length
        const result = await api.runClaude(
          { ...program, cwd, env, signal },
          {
            handshake,
            fileApproval: files,
            claudeAccount: account,
            session,
            save: files ? async (ref) => saved.push(ref) : undefined,
            input: {
              ...input,
              ctx: { ...input.ctx, entry },
              signal,
              req: { ...input.req, text: id + ' @' + privateFile },
              access: { ...input.access, root: cwd },
              validate: async () => signal.throwIfAborted(),
              emit: () => {},
              approve: async (summary) => {
                const { path } = JSON.parse(summary)
                prompts.push(path)
                return path === approved
              },
            },
          }
        )
        assert.equal(existsSync(marker), false)
        assert.equal(existsSync(denied), false)
        assert.equal(launches.every(Boolean), true)
        if (refused) {
          assert.notEqual(result.state, 'completed')
          assert.equal(requests.length, 0)
          assert.deepEqual(saved, [])
          return
        }
        assert.equal(result.state, 'completed')
        assert.equal(result.answer?.text, '已收到')
        assert.equal(launches.length, before + 1)
        assert.equal(existsSync(launches[before]), files)
        assert.equal(requests.length, writes.length + 1)
        for (const request of requests) {
          assert.deepEqual(request, {
            authenticated: true,
            selected: true,
            isolated: true,
            current: true,
            history,
            tools: files ? ['Edit', 'Write'] : [],
          })
        }
        assert.deepEqual(prompts, files ? writes : [])
        assert.equal(saved.length, files ? 1 : 0)
        assert.deepEqual(api.claudeIdentity(home), identity)
        earlier.push(id)
        return { id, session: saved[0], directory: launches[before] }
      }
      await t.test(
        '群聊与手机逐轮隔离，保留路由前缀和模型，不继承自定义请求头、插件、用户变量或项目设置',
        async () => {
          const group = await run({ writes: [denied] })
          const phone = await run({ entry: 'phone' })
          assert.notEqual(group.directory, phone.directory)
        }
      )
      const first = await run({ entry: 'phone', files: true, writes: [approved, denied] })
      assert.equal(readFileSync(approved, 'utf8'), 'marker')
      await t.test('手机项目逐次审批，拒绝无写入，续聊仅恢复原生会话', async () => {
        const resumed = await run({
          entry: 'phone',
          files: true,
          session: first.session,
          history: [first.id],
        })
        assert.equal(resumed.session, first.session)
        assert.equal(resumed.directory, first.directory)
      })
      await t.test('凭据变更后原委托和项目续聊失效', async () => {
        setup({ ...route, [key]: 'replacement-' + randomUUID() })
        const current = api.claudeIdentity(home)
        assert.ok(current.identified)
        assert.notEqual(current.accountRef, identity.accountRef)
        await run({ refused: true })
        await run({
          entry: 'phone',
          files: true,
          session: first.session,
          account: current.accountRef,
          refused: true,
        })
      })
    }
  )
}
