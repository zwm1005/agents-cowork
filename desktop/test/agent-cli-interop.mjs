// 仅手工选中的本机可执行文件。真实 CLI 和独立临时账号目录，模型响应只由回环 HTTP 服务提供。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
  readdirSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { buildSync } from 'esbuild'
import { randomUUID } from 'node:crypto'

import { response } from './agent-cli-model.mjs'

for (const kind of ['claude', 'codex', 'opencode']) {
  const path = process.env['COWORK_TEST_' + kind.toUpperCase()]
  test(
    '隔离模型 · ' + kind + ' 实际程序握手、文字答复、工具隔离和运行中停止',
    { skip: !path, timeout: 120000 },
    async (t) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-real-cli-')))
      t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
      const home = join(root, 'home')
      const cwd = join(root, 'empty')
      mkdirSync(home)
      mkdirSync(cwd)
      const outfile = join(root, 'drivers.cjs')
      buildSync({
        stdin: {
          resolveDir: process.cwd(),
          contents: [
            './src/agents/discovery',
            './src/agents/registry',
            './src/agents/adapters/programs',
            './src/agents/adapters/claude',
            './src/agents/adapters/acp',
            './src/agents/adapters/codex',
          ]
            .map((name) => "export * from '" + name + "'")
            .join('\n'),
        },
        platform: 'node',
        bundle: true,
        outfile,
        target: 'node22',
      })
      const api = createRequire(import.meta.url)(outfile)
      const def = {
        path,
        label: kind,
        networkRef: 'direct',
        kind: kind === 'opencode' ? 'acp' : kind,
        source: kind === 'opencode' ? 'opencode' : 'cli',
      }
      const discover = api.createProgramDiscovery()
      const program = await discover(def)
      const probe =
        kind === 'codex' ? api.probeCodex : kind === 'claude' ? api.probeClaude : api.probeAcp
      const handshake = await api.withProbeDirectory(AbortSignal.timeout(15000), (env) =>
        probe({ ...env, ...program })
      )
      t.diagnostic(
        [process.platform, process.arch, kind, handshake.version, handshake.protocol].join(' ')
      )
      const traces = []
      const text = '收到测试消息'
      let key
      const earlier = []
      const marker = join(root, 'forbidden.txt')
      let denied = 0,
        leaks = 0,
        pending = 0,
        forbid = false
      let cancel
      let seen = 0
      const server = createServer(async (req, res) => {
        if (!/\/(messages|chat\/completions|responses)(\?|$)/.test(req.url)) {
          res.writeHead(404).end()
          return
        }
        let body = ''
        for await (const chunk of req) {
          body += chunk
        }
        if (
          (kind === 'codex' && body.includes(cwd)) ||
          body.includes('private-marker-') ||
          !body.includes(key) ||
          earlier.some((value) => body.includes(value))
        ) {
          leaks++
          res.writeHead(400).end()
          return
        }
        seen++
        traces.push(
          (JSON.parse(body).tools ?? []).map(
            (tool) => tool.name ?? tool.function?.name ?? tool.type
          )
        )
        if (cancel) {
          pending++
          res.once('close', () => {
            pending--
          })
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.flushHeaders()
          cancel()
          return
        }
        const attack =
          forbid && !body.includes(marker) && !body.includes('tool_result') && denied < 2
        if (attack) {
          denied++
        }
        response(res, kind, text, attack ? marker : undefined)
      })
      t.after(() => {
        server.close()
        server.closeAllConnections()
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const base = 'http://127.0.0.1:' + server.address().port
      const env = {
        HOME: home,
        TMPDIR: root,
        PATH: '/usr/bin:/bin',
        LANG: 'en_US.UTF-8',
        XDG_CONFIG_HOME: join(home, 'config'),
        XDG_DATA_HOME: join(home, 'data'),
        XDG_CACHE_HOME: join(home, 'cache'),
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        ANTHROPIC_BASE_URL: base,
        ANTHROPIC_API_KEY: 'test-placeholder',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
        OPENCODE_DISABLE_MODELS_FETCH: '1',
        OPENCODE_DISABLE_AUTOUPDATE: '1',
        OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          model: 'local/fixture',
          small_model: 'local/fixture',
          enabled_providers: ['local'],
          permission: { '*': 'deny' },
          provider: {
            local: {
              npm: '@ai-sdk/openai-compatible',
              name: 'Local',
              options: { baseURL: base + '/v1', apiKey: 'test-placeholder' },
              models: { fixture: { name: 'fixture' } },
            },
          },
        }),
      }
      writeFileSync(
        join(home, 'config.toml'),
        'model_provider="mock"\nmodel="gpt-5.4"\n[model_providers.mock]\nname="Mock"\nwire_api="responses"\nbase_url="' +
          base +
          '/v1"\n'
      )
      const owner = {
        entry: 'local',
        scopeId: 'settings',
        principal: 'test-local',
        grantRevision: 1,
      }
      let agentRef, registry, drivers
      let workspace = 'a'
      if (kind === 'codex') {
        writeFileSync(
          join(home, 'auth.json'),
          JSON.stringify({ OPENAI_API_KEY: 'test-placeholder' })
        )
        drivers = api.createProgramDrivers({
          codexHome: home,
          textWorkspace: () => workspace,
          resolve: (ctx, ref) => registry.resolve(ctx, ref),
        })
        registry = api.createAgentRegistry({
          drivers: drivers.drivers,
          authorizeSettings: () => true,
          confirm: async () => true,
        })
        agentRef = registry.settings.register(owner, { ...def, path: program.executable }).agentRef
        const row = await registry.settings.probe(owner, agentRef)
        assert.equal(row.status, 'localOnly')
        assert.deepEqual(row.features.sort(), ['cancel', 'start'])
      }
      const run = async (stop, entry = 'local') => {
        if (key) {
          earlier.push(key)
        }
        key = randomUUID()
        const ctl = new AbortController()
        const signal = AbortSignal.any([ctl.signal, AbortSignal.timeout(16000)])
        if (stop) {
          cancel = () => ctl.abort()
        }
        const input = {
          req: { text: key },
          access: { root: cwd },
          signal,
          validate: async () => signal.throwIfAborted(),
          emit: () => {},
          approve: async () => false,
        }
        if (kind === 'codex') {
          const ctx = { ...owner, entry }
          const agent = await registry.resolve(ctx, agentRef)
          assert.ok(agent)
          return drivers.run({
            ...input,
            ctx,
            req: {
              text: key,
              target: 'local',
              workspaceRef: 'trial',
              agentRef,
              requestId: randomUUID(),
            },
            access: {
              mode: 'local',
              workspaceRef: 'trial',
              root: cwd,
              agent,
              allowed: agent.features,
            },
          })
        }
        const execute = kind === 'claude' ? api.runClaude : api.runAcp
        return execute({ ...program, env, cwd, signal }, { handshake, input, fileApproval: false })
      }
      const result = await run(false)
      t.diagnostic(
        '完成状态 ' +
          result.state +
          '，回环请求 ' +
          seen +
          '，工具 ' +
          JSON.stringify(traces).slice(0, 160)
      )
      assert.equal(result.state, 'completed')
      assert.equal(result.answer.text, text)
      if (registry) {
        assert.equal((await registry.settings.probe(owner, agentRef)).canDelegate, false)
        assert.equal(await registry.resolve({ ...owner, entry: 'group' }, agentRef), undefined)
      }
      forbid = true
      const refusal = await run(false)
      t.diagnostic(
        '模拟越权写入 ' +
          denied +
          ' 次，终态 ' +
          refusal.state +
          '，工具 ' +
          JSON.stringify(traces).slice(0, 170)
      )
      assert.ok(denied > 0)
      assert.equal(existsSync(marker), false)
      forbid = false
      const original = seen
      const stopped = await run(true)
      t.diagnostic('停止状态 ' + stopped.state + '，回环请求 ' + seen)
      assert.ok(seen > original)
      assert.equal(stopped.state, 'cancelled')
      for (let i = 0; i < 40 && pending; i++) {
        await delay(50)
      }
      assert.equal(pending, 0)
      if (registry) {
        const q = drivers.details(agentRef).qualification
        if (q) {
          assert.deepEqual(q, { text: true, stop: true })
          assert.equal(await registry.resolve({ ...owner, entry: 'phone' }, agentRef), undefined)
          assert.equal((await registry.settings.probe(owner, agentRef)).canDelegate, true)
          cancel = undefined
          writeFileSync(join(cwd, 'private.txt'), 'private-marker-' + randomUUID())
          for (const entry of ['group', 'phone']) {
            assert.equal((await run(false, entry)).answer.text, text)
          }
          assert.deepEqual(readdirSync(cwd), ['private.txt'])
          workspace = 'b'
          assert.equal(await registry.resolve({ ...owner, entry: 'group' }, agentRef), undefined)
          assert.equal((await registry.settings.probe(owner, agentRef)).canDelegate, false)
          assert.deepEqual(drivers.details(agentRef).qualification, { text: false, stop: false })
          t.diagnostic('精确构建通过本机双试跑、复检后群/手机驱动分流、工作区变更失效')
        } else {
          t.diagnostic('该构建未列入本机委托验证，仍限本机试跑 ' + program.sha256)
        }
      }
      assert.equal(leaks, 0)
      assert.equal(traces.flat().length, 0)
      assert.equal(existsSync(marker), false)
      if (!registry) {
        assert.deepEqual(readdirSync(cwd), [])
      }
      assert.deepEqual(await discover(def), program)
    }
  )
}
