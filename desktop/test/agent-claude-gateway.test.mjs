import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { api, fixture, unix } from './agent-programs-fixture.mjs'

const route = {
  ANTHROPIC_BASE_URL: 'https://gateway.example.invalid/prefix',
  ANTHROPIC_AUTH_TOKEN: 'file-test-only',
  ANTHROPIC_MODEL: 'claude-test[1m]',
}
function gateway(home, env = route) {
  const folder = join(home, '.claude')
  mkdirSync(folder, { recursive: true })
  const file = join(folder, 'settings.json')
  writeFileSync(file, JSON.stringify({ env }))
  return file
}

function cli(mode, log) {
  const send = (value) => process.stdout.write(JSON.stringify(value) + '\n')
  const provider = 'firstParty'
  const env = process.env
  const fs = require('node:fs')
  const record = (value) => fs.appendFileSync(log, value + '\n')
  const session_id = 'cb926acc-c29d-4b21-9fc7-8de4c3327156'
  if (process.argv.includes('auth')) {
    record('auth')
    return send({
      loggedIn: true,
      apiProvider: provider,
      authMethod: mode === 'oauth' ? 'claude.ai' : 'oauth_token',
    })
  }
  const fromEnv = mode === 'env'
  const valid =
    env.ANTHROPIC_BASE_URL ===
      (fromEnv ? 'http://localhost:7860/prefix' : 'https://gateway.example.invalid/prefix') &&
    env.ANTHROPIC_AUTH_TOKEN === (fromEnv ? 'env-test-only' : 'file-test-only') &&
    env.ANTHROPIC_MODEL === (fromEnv ? undefined : 'claude-test[1m]') &&
    !env.ANTHROPIC_API_KEY &&
    !env.ANTHROPIC_CUSTOM_HEADERS &&
    !process.argv.includes(env.ANTHROPIC_AUTH_TOKEN)
  require('node:readline')
    .createInterface({ input: process.stdin })
    .on('line', (line) => {
      const req = JSON.parse(line)
      if (req.type === 'control_request') {
        const account = {
          apiProvider: provider,
          tokenSource: mode === 'different' ? 'claude.ai' : 'ANTHROPIC_AUTH_TOKEN',
        }
        send({
          type: 'control_response',
          response: { subtype: 'success', request_id: req.request_id, response: { account } },
        })
      } else if (req.type === 'user') {
        record(valid ? 'sent' : 'wrong')
        send({
          type: 'system',
          subtype: 'init',
          session_id,
          cwd: process.cwd(),
          permissionMode: 'default',
          apiKeySource: mode === 'mixed' ? 'ANTHROPIC_API_KEY' : 'none',
          tools: [],
          mcp_servers: [],
          plugins: [],
          skills: [],
          slash_commands: [],
        })
        send({ type: 'result', session_id, subtype: 'success', is_error: false, result: '42' })
      }
    })
}
function prepare(mode) {
  const s = fixture(cli, mode)
  const file = gateway(s.home)
  const identity = api.claudeIdentity(s.home)
  s.run.claudeAccount = identity.accountRef
  s.run.fileApproval = false
  s.run.save = undefined
  s.input.ctx = { ...s.owner, entry: 'phone' }
  return { ...s, file, identity }
}
test(
  '网关 · 用户路由无需 OAuth，身份只保留摘要，模型、地址、凭据任一变更均使旧请求失效',
  unix,
  async () => {
    const s = prepare('file')
    assert.ok(s.identity.identified)
    assert.doesNotMatch(JSON.stringify(s.identity), /file-test-only|gateway\.example|claude-test/)
    assert.equal((await api.runClaude(s.launch, s.run)).answer.text, '42')
    assert.equal(readFileSync(s.log, 'utf8'), 'auth\nsent\n')
    for (const change of [
      { ANTHROPIC_MODEL: 'different' },
      { ANTHROPIC_BASE_URL: 'https://new.example.invalid' },
      { ANTHROPIC_AUTH_TOKEN: 'replacement' },
    ]) {
      gateway(s.home, { ...route, ...change })
      assert.notEqual(api.claudeIdentity(s.home).accountRef, s.identity.accountRef)
      assert.equal((await api.runClaude(s.launch, s.run)).state, 'authRequired')
    }
    assert.equal(readFileSync(s.log, 'utf8'), 'auth\nsent\n')
  }
)

test('网关 · 启动环境优先，地址、凭据及模型不得跨来源拼接', unix, async (t) => {
  const s = prepare('env')
  process.env.ANTHROPIC_BASE_URL = 'http://localhost:7860/prefix/'
  t.after(() => {
    delete process.env.ANTHROPIC_BASE_URL
    delete process.env.ANTHROPIC_AUTH_TOKEN
    delete process.env.ANTHROPIC_CUSTOM_HEADERS
  })
  assert.equal(api.claudeIdentity(s.home).identified, false)
  assert.equal((await api.runClaude(s.launch, s.run)).state, 'authRequired')
  assert.equal(existsSync(s.log), false)
  process.env.ANTHROPIC_AUTH_TOKEN = 'env-test-only'
  process.env.ANTHROPIC_CUSTOM_HEADERS = 'X-Test: should-not-copy'
  const current = api.claudeIdentity(s.home)
  assert.notEqual(current.accountRef, s.identity.accountRef)
  s.run.claudeAccount = current.accountRef
  assert.equal((await api.runClaude(s.launch, s.run)).state, 'completed')
  assert.equal(readFileSync(s.log, 'utf8'), 'auth\nsent\n')
})

test(
  '网关 · 缺少或冲突的认证、无效地址、配置链接与损坏文件均不回退到已有 OAuth',
  unix,
  async () => {
    const s = prepare('file')
    writeFileSync(
      join(s.home, '.claude.json'),
      JSON.stringify({
        oauthAccount: {
          accountUuid: 'cb926acc-c29d-4b21-9fc7-8de4c3327156',
          organizationUuid: 'cb926acc-c29d-4b21-9fc7-8de4c3327157',
          emailAddress: 'test@example.invalid',
        },
      })
    )
    writeFileSync(join(s.home, '.claude', '.credentials.json'), 'fake')
    gateway(s.home, {})
    const oauth = api.claudeIdentity(s.home)
    assert.ok(oauth.identified)
    s.run.claudeAccount = oauth.accountRef
    for (const change of [
      { ANTHROPIC_API_KEY: 'colliding' },
      { ANTHROPIC_BASE_URL: undefined },
      { ANTHROPIC_AUTH_TOKEN: '' },
      { ANTHROPIC_AUTH_TOKEN: '$TOKEN' },
      { ANTHROPIC_MODEL: 'model\ninvalid' },
      ...[
        '',
        'http://example.invalid',
        'https://a:b@example.invalid',
        'https://example.invalid/?key=test',
        'file:///tmp/route',
        'https://example.invalid/#fragment',
      ].map((ANTHROPIC_BASE_URL) => ({ ANTHROPIC_BASE_URL })),
    ]) {
      gateway(s.home, { ...route, ...change })
      assert.equal(api.claudeIdentity(s.home).identified, false)
      assert.equal((await api.runClaude(s.launch, s.run)).state, 'authRequired')
    }
    writeFileSync(s.file, '{')
    assert.equal(api.claudeIdentity(s.home).identified, false)
    assert.equal(existsSync(s.log), false)
    const linked = fixture(cli)
    mkdirSync(join(linked.home, '.claude'))
    symlinkSync(gateway(s.home), join(linked.home, '.claude', 'settings.json'))
    assert.equal(api.claudeIdentity(linked.home).identified, false)
  }
)

test('网关 · 复核认证来源、发出正文前的配置和启动回执', unix, async () => {
  for (const mode of ['oauth', 'different', 'changed', 'mixed']) {
    const s = prepare(mode)
    if (mode === 'changed') {
      s.input.validate = async () => {
        gateway(s.home, { ...route, ANTHROPIC_AUTH_TOKEN: 'replacement' })
      }
    }
    const result = await api.runClaude(s.launch, s.run)
    assert.equal(result.state, mode === 'mixed' ? 'unknown' : 'authRequired')
    assert.equal(readFileSync(s.log, 'utf8'), mode === 'mixed' ? 'auth\nsent\n' : 'auth\n')
    assert.deepEqual(s.saved, [])
  }
})
