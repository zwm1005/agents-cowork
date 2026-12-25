import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { api, fixture, unix, codex } from './agent-programs-fixture.mjs'

function setup(verified = true) {
  const s = fixture(codex)
  let registry
  let proxy = 'http://proxy.example'
  const programs = { codex: async () => s.cli }
  const host = api.createProgramDrivers({
    programs,
    codexHome: s.home,
    desktopVerified: verified,
    network: async () => ({ HTTPS_PROXY: proxy }),
    resolve: (ctx, ref) => registry.resolve(ctx, ref),
  })
  registry = api.createAgentRegistry({
    programs,
    drivers: host.drivers,
    authorizeSettings: (ctx) => ctx === s.owner,
    confirm: async () => true,
  })
  function register(label = 'Codex', networkRef = 'codex') {
    return registry.settings.register(s.owner, {
      kind: 'codex',
      label,
      source: 'desktop',
      networkRef,
    }).agentRef
  }
  const probe = (ref) => registry.settings.probe(s.owner, ref)
  return {
    ...s,
    registry,
    host,
    register,
    probe,
    changeProxy(value) {
      proxy = value
    },
  }
}

test(
  'U05 Codex CLI 仅 initialize/initialized，探测目录独立，不枚举项目或发起任务',
  unix,
  async () => {
    const s = fixture(codex)
    assert.deepEqual(await api.probeCodex(s.launch), {
      protocol: 'Codex App Server',
      version: '0.131.0',
    })
    const messages = readFileSync(s.log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert.deepEqual(
      messages.map((m) => m.method),
      ['initialize', 'initialized']
    )
    assert.ok(messages.every((m) => m.env === s.root))
    await assert.rejects(api.probeCodex(fixture(codex, 'invalid').launch), /unsupportedVersion/)
  }
)

test('U05 主进程从可信登记恢复 Codex，正式和只读复用原执行器，禁用后阻断新任务', unix, async () => {
  const s = setup()
  const agentRef = s.register()
  assert.equal(existsSync(s.log), false)
  assert.equal((await s.probe(agentRef)).canDelegate, true)
  assert.equal(s.host.details(agentRef).version, '0.131.0')
  const ctx = { ...s.owner, entry: 'group' }
  const agent = await s.registry.resolve(ctx, agentRef)
  assert.ok(agent.features.includes('isolatedAnalysis'))
  s.input.ctx = ctx
  s.input.req.agentRef = agentRef
  s.input.access.agent = agent
  assert.equal((await s.host.run(s.input)).answer.text, '正式执行')
  const req = { purpose: 'groupRead', requestId: 'read', text: '读取项目' }
  const read = await s.host.analyze({ ...s.input, agentRef, req })
  assert.equal(read.summary, '只读分析')
  const messages = readFileSync(s.log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const [local, isolated] = messages.filter((m) => m.method === 'thread/start')
  assert.equal(local.params.ephemeral, false)
  assert.equal(local.cwd, s.root)
  assert.equal(isolated.params.ephemeral, true)
  assert.notEqual(isolated.cwd, s.root)
  assert.equal(isolated.params.sandbox, 'read-only')
  s.registry.settings.setEnabled(s.owner, agentRef, false)
  assert.equal((await s.host.run(s.input)).state, 'rejected')
})

test('U05 探测不等于委托授权，同一程序的实例、代理或文件变化均需重新核验', unix, async () => {
  const s = setup(false)
  const first = s.register()
  const second = s.register('Codex 2', 'direct')
  for (const ref of [first, second]) {
    assert.equal((await s.probe(ref)).status, 'localOnly')
    assert.equal(await s.registry.resolve({ ...s.owner, entry: 'group' }, ref), undefined)
  }
  s.input.req.agentRef = first
  s.input.access.agent = await s.registry.resolve(s.owner, second)
  assert.equal((await s.host.run(s.input)).state, 'rejected')
  s.input.access.agent = await s.registry.resolve(s.owner, first)
  s.changeProxy('http://new.example')
  assert.equal((await s.host.run(s.input)).state, 'rejected')
  assert.equal(s.registry.settings.list(s.owner)[0].status, 'changed')
  s.changeProxy('http://proxy.example')
  appendFileSync(s.cli, '\n// changed')
  assert.equal(await s.registry.resolve(s.owner, second), undefined)
})
