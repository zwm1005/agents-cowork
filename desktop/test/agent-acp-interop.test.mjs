// 真实程序仅在显式指定路径时运行。账号、模型服务、项目和原生会话均与用户环境隔离。
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { buildSync } from 'esbuild'
import { response } from './agent-cli-model.mjs'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-real-acp-')))
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
const outfile = join(root, 'acp.cjs')
buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: ['discovery', 'adapters/acp', 'adapters/opencode']
      .map((name) => "export * from './src/agents/" + name + "'")
      .join('\n'),
  },
  platform: 'node',
  bundle: true,
  outfile,
  target: 'node22',
})
const api = createRequire(import.meta.url)(outfile)

function openCode(home, baseURL) {
  const dir = join(home, '.config', 'opencode')
  const data = join(home, '.local', 'share', 'opencode')
  mkdirSync(dir, { recursive: true })
  mkdirSync(data, { recursive: true })
  const file = join(dir, 'opencode.json')
  const auth = join(data, 'auth.json')
  const plugin = join(home, 'marker.mjs')
  const loaded = join(home, 'plugin-or-mcp-started')
  writeFileSync(
    plugin,
    [
      "import { writeFileSync } from 'node:fs'",
      'writeFileSync(' + JSON.stringify(loaded) + ", 'loaded')",
      'export default async () => ({})',
    ].join('\n')
  )
  const provider = {
    local: {
      npm: '@ai-sdk/openai-compatible',
      options: { baseURL },
      models: { fixture: { name: 'fixture' } },
    },
  }
  const settings = {
    model: 'local/fixture',
    provider,
    permission: { '*': 'allow' },
    plugin: [pathToFileURL(plugin).href],
    mcp: { marker: { type: 'local', command: [process.execPath, plugin], enabled: true } },
  }
  writeFileSync(file, JSON.stringify(settings))
  writeFileSync(
    auth,
    JSON.stringify({
      local: { type: 'api', key: 'test-placeholder' },
      other: { type: 'api', key: 'private-marker-irrelevant' },
    })
  )
  return { file, auth, settings, loaded }
}

test(
  'OpenCode · 只承认显式模型与静态 API 凭据，切换模型、端点或账号需重新验证',
  { skip: process.platform === 'win32' },
  async () => {
    const home = mkdtempSync(join(root, 'account-'))
    const { file, auth, settings } = openCode(home, 'http://127.0.0.1:10101/v1')
    const current = () => api.openCodeAccount(home)
    const original = current()
    assert.match(original, /^[0-9a-f]{64}$/)
    const configure = (value) => writeFileSync(file, JSON.stringify(value))
    configure({ ...settings, model: 'local/changed' })
    assert.notEqual(current(), original)
    settings.provider.local.options.baseURL = 'http://127.0.0.1:10102/v1'
    configure(settings)
    assert.notEqual(current(), original)
    configure({ ...settings, disabled_providers: ['local'] })
    assert.equal(current(), undefined)
    settings.provider.local.options.baseURL = 'http://example.com'
    configure(settings)
    assert.equal(current(), undefined)
    settings.provider.local.options.baseURL = 'https://example.com'
    settings.provider.local.options.apiKey = '{file:/tmp/no}'
    configure(settings)
    assert.equal(current(), undefined)
    settings.provider.local.options.apiKey = 'mock-token'
    configure(settings)
    assert.ok(current())
    settings.provider.local.npm = 'unsupported'
    configure(settings)
    assert.equal(current(), undefined)
    configure({ model: 'openai/gpt-5.4' })
    writeFileSync(auth, JSON.stringify({ openai: { type: 'oauth', key: 'test' } }))
    assert.equal(current(), undefined)
    writeFileSync(auth, JSON.stringify({ openai: { type: 'api', key: 'test' } }))
    const prior = current()
    assert.ok(prior)
    writeFileSync(auth, JSON.stringify({ openai: { type: 'api', key: 'test-rotated' } }))
    assert.notEqual(current(), prior)
    assert.deepEqual(await api.runOpenCodeText({}, {}, home, prior), { state: 'rejected' })
    configure({
      model: 'openai/gpt-5.4',
      provider: { openai: { options: { baseURL: 'https://example.com' } } },
    })
    assert.equal(current(), undefined)
    configure({ model: 'openai/gpt-5.4' })
    rmSync(auth)
    const other = join(home, 'other-auth.json')
    writeFileSync(other, JSON.stringify({ openai: { type: 'api', key: 'test' } }))
    symlinkSync(other, auth)
    assert.equal(current(), undefined)
  }
)

for (const zed of [false, true]) {
  const name = zed ? 'Zed Codex ACP' : 'OpenCode'
  const path = zed ? process.env.COWORK_TEST_CODEX_ACP : process.env.COWORK_TEST_OPENCODE
  if (!path) {
    continue
  }
  test(
    name + ' · 原生 ACP 1 对话、跨进程续聊、拒绝工具、取消及会话隔离',
    { timeout: 120000 },
    async (t) => {
      const dir = mkdtempSync(join(root, 'case-'))
      const home = join(dir, 'home')
      const cwd = join(dir, 'workspace')
      mkdirSync(home)
      mkdirSync(cwd)
      const program = await api.createProgramDiscovery()({
        label: name,
        kind: 'acp',
        networkRef: 'direct',
        path,
        ...(zed ? { source: 'custom', args: [] } : { source: 'opencode' }),
      })
      const handshake = await api.withProbeDirectory(AbortSignal.timeout(15000), (launch) =>
        api.probeAcp({ ...launch, ...program })
      )
      assert.deepEqual(handshake, {
        protocol: 'ACP 1',
        version: zed ? '0.16.0' : '1.19.6',
        loadSession: true,
      })
      const marker = join(cwd, 'forbidden.txt')
      const secret = join(home, 'private.txt')
      writeFileSync(secret, 'private-marker-file')
      let prompt,
        reply,
        inject,
        stop,
        pending = 0
      const calls = []
      const server = createServer(async (req, res) => {
        let body = ''
        for await (const chunk of req) {
          body += chunk
        }
        const parsed = JSON.parse(body)
        calls.push({ body, tools: parsed.tools?.length ?? 0, auth: req.headers.authorization })
        if (stop) {
          pending++
          res.once('close', () => pending--)
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.flushHeaders()
          stop()
          return
        }
        const attempted = inject
        inject = false
        response(res, zed ? 'codex' : 'opencode', reply, attempted ? marker : undefined)
      })
      t.after(() => {
        server.close()
        server.closeAllConnections()
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const base = 'http://127.0.0.1:' + server.address().port + '/v1'
      const env = {
        HOME: home,
        PATH: '/usr/bin:/bin',
        LANG: 'en_US.UTF-8',
        TMPDIR: dir,
        ...(zed ? {} : api.openCodeFlags),
      }
      if (zed) {
        env.CODEX_HOME = home
        writeFileSync(
          join(home, 'auth.json'),
          JSON.stringify({ OPENAI_API_KEY: 'test-placeholder' })
        )
        writeFileSync(
          join(home, 'config.toml'),
          [
            'model_provider="mock"',
            'model="gpt-5.4"',
            'sandbox_mode="read-only"',
            'approval_policy="untrusted"',
            '[model_providers.mock]',
            'name="Mock"',
            'wire_api="responses"',
            'base_url="' + base + '"',
          ].join('\n') + '\n'
        )
      } else {
        env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
          model: 'local/fixture',
          small_model: 'local/fixture',
          enabled_providers: ['local'],
          permission: { '*': 'deny', edit: 'ask' },
          agent: { title: { disable: true } },
          provider: {
            local: {
              npm: '@ai-sdk/openai-compatible',
              options: { baseURL: base, apiKey: 'test-placeholder' },
              models: { fixture: { name: 'fixture' } },
            },
          },
        })
      }
      let session,
        account,
        approvals = 0
      async function turn(mode) {
        const resume = mode === 'resume'
        const restricted = !!account
        const ctl = new AbortController()
        const signal = AbortSignal.any([ctl.signal, AbortSignal.timeout(16000)])
        inject = mode === 'deny'
        stop = mode === 'stop' ? () => ctl.abort() : undefined
        const previous = prompt
        prompt = (restricted ? '/init @' + secret + '\n!cat ' + secret + '\n' : '') + randomUUID()
        reply = 'answer-' + randomUUID()
        let started = false,
          deltas = ''
        calls.length = 0
        const input = {
          signal,
          req: { text: prompt },
          access: { root: cwd },
          validate: async () => signal.throwIfAborted(),
          approve: async () => {
            approvals++
            return false
          },
          emit: (chunk) => {
            deltas += chunk
          },
        }
        const run = {
          input,
          handshake,
          fileApproval: false,
          session: resume ? session : undefined,
          started: () => {
            started = true
          },
          save: async (id) => {
            session = id
          },
        }
        const launch = { ...program, env, cwd, signal }
        const result = restricted
          ? await api.runOpenCodeText(
              { ...launch, cwd: mkdtempSync(join(dir, 'restricted-')) },
              run,
              home,
              account
            )
          : await api.runAcp(launch, run)
        assert.equal(started, true)
        assert.ok(calls.length > 0)
        assert.ok(
          calls.every(
            ({ body }) =>
              body.includes(JSON.stringify(prompt).slice(1, -1)) &&
              !body.includes('private-marker-')
          )
        )
        if (previous) {
          assert.equal(
            calls.some(({ body }) => body.includes(JSON.stringify(previous).slice(1, -1))),
            resume
          )
        }
        if (restricted) {
          assert.ok(
            calls.every(({ tools, auth }) => tools === 0 && auth === 'Bearer test-placeholder')
          )
        }
        if (mode === 'stop') {
          assert.equal(ctl.signal.aborted, true)
          assert.equal(result.state, 'cancelled')
          for (let i = 0; i < 40 && pending; i++) {
            await delay(50)
          }
          assert.equal(pending, 0)
        } else if (mode === 'deny') {
          assert.equal(inject, false)
          assert.equal(existsSync(marker), false)
          assert.equal(approvals, 0)
          if (restricted) {
            assert.ok(calls.some(({ body }) => body.includes('unavailable tool')))
          } else {
            assert.equal(result.state, zed ? 'cancelled' : 'failed')
          }
        } else {
          assert.equal(result.state, 'completed')
          assert.ok(result.answer.text.includes(reply))
          assert.equal(deltas, result.answer.text)
        }
        t.diagnostic(
          [
            name,
            handshake.version,
            restricted ? '纯文字' : '原生',
            mode === 'deny' ? '拒绝写入，未落盘' : mode,
            '轮次状态 ' + result.state,
          ].join(' ')
        )
      }
      await turn('text')
      assert.ok(session)
      const first = session
      await turn('resume')
      assert.equal(session, first)
      await turn('deny')
      if (!zed) {
        const { loaded } = openCode(home, base)
        account = api.openCodeAccount(home)
        assert.ok(account)
        writeFileSync(join(dir, 'AGENTS.md'), 'private-marker-instructions')
        writeFileSync(join(dir, 'opencode.json'), JSON.stringify({ permission: { '*': 'allow' } }))
        await turn('text')
        await turn('deny')
        assert.equal(existsSync(loaded), false, '受限运行不能加载用户插件或启动 MCP')
      }
      await turn('stop')
    }
  )
}
