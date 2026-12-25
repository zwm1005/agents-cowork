import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSync } from 'esbuild'
import { admin, api, collect, fixture, remote, until } from './agent-fixture.mjs'

const dir = mkdtempSync(join(tmpdir(), 'cowork-group-access-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const outfile = join(dir, 'group.cjs')
buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: ['registry', 'group-access', 'policy', 'bindings']
      .map((name) => "export * from './src/agents/" + name + "'")
      .join('\n'),
  },
  platform: 'node',
  target: 'node22',
  bundle: true,
  format: 'cjs',
  outfile,
})
const {
  createAgentRegistry,
  createGroupAccess,
  GroupPolicyStore,
  SessionBindings,
  previewGroupMigration,
  remoteTarget,
} = createRequire(import.meta.url)(outfile)
const room = '1'.repeat(32)
const [self, read, write, deep, off] = ['AAAAAAAA', 'BBBBBBBB', 'CCCCCCCC', 'DDDDDDDD', 'EEEEEEEE']
const fp = 'e'.repeat(64)
const endpoint = 'https://knowledge.example/tenant-A/rpc'
const vault = () => ({ seal: (s) => Buffer.from(s), open: (b) => b.toString() })

async function group(t) {
  const base = fixture(t)
  const { root, setup, db } = base
  const file = join(base.dir, 'codex.exe')
  copyFileSync(process.platform === 'win32' ? process.execPath : '/usr/bin/true', file)
  // 真注册表和协议探测流程，仅读取测试文件，不启动外部程序或网络请求。
  const driver = {
    inspect: async () => ({
      accountRef: 'account',
      version: '1.0',
      fingerprint: 'verified-instance',
    }),
    probe: async () => ({
      features: [
        'start',
        'cancel',
        'approval',
        'isolatedAnalysis',
        'image',
        'resume',
        'remoteText',
        'outboundConfirm',
        'taskQuery',
        'supplement',
      ],
      delegationVerified: true,
      authenticated: true,
    }),
  }
  const registry = createAgentRegistry({
    drivers: { codex: driver, dsh: driver, a2a: driver },
    programs: { codex: async () => file, dsh: async () => file },
    authorizeSettings: (ctx) => ctx === admin,
    confirm: async () => true,
  })
  async function add(definition) {
    const { agentRef } = registry.settings.register(admin, definition)
    const result = await registry.settings.probe(admin, agentRef)
    assert.equal(result.status, 'ready')
    return registry.resolve(admin, agentRef)
  }
  const codex = await add({
    kind: 'codex',
    source: 'desktop',
    label: 'Codex',
    networkRef: 'default',
  })
  const dsh = await add({
    kind: 'dsh',
    source: 'desktop',
    label: 'DeepSeek',
    networkRef: 'default',
  })
  const a2a = await add({ kind: 'a2a', source: 'remote', label: '知识库', bindingRef: 'saved' })
  let legacy = true
  const rooms = {
    list: () => [
      {
        id: room,
        root,
        project: 'demo',
        autoRead: false,
        allowed: legacy ? [read, write, deep] : [],
        local: legacy ? { devices: [write, deep], dsh: [deep], path: root } : undefined,
      },
    ],
    get: () => ({
      id: room,
      self,
      project: 'demo',
      signer: 'signer',
      seed: 'seed',
      directory: {
        entries: [self, read, write, deep, off].map((device) => ({ device, key: device })),
      },
    }),
    check: ({ device }) => ({
      root,
      local: device !== read,
      dshFingerprint: device === deep ? fp : undefined,
    }),
  }
  const store = new GroupPolicyStore(db, vault, rooms)
  const sources = { codexEnabled: true, windows: false, codex, dsh: { ...dsh, dshFingerprint: fp } }
  const { snapshot, blocked } = previewGroupMigration(rooms, room, sources)
  assert.deepEqual(blocked, [])
  store.stage(room, sources, snapshot)
  legacy = false
  store.activate(room)
  const sessions = new SessionBindings(db, vault)
  const ctx = (device) => store.context(room, device)
  const options = {
    registry,
    store,
    sessions,
    dshFingerprint: (path) => (path === root ? fp : undefined),
    destination: (agent) => ({ ...agent, endpoint }),
  }
  const connect = (patch = {}) =>
    new api.UnifiedAgentService({
      ...setup,
      ...createGroupAccess({ ...options, ...patch }),
    })
  const local = (who, requestId) => {
    const target = store.grant(who)
    return {
      target: 'local',
      requestId,
      text: '请看下',
      agentRef: target.agent.agentRef,
      workspaceRef: target.workspaceRef,
    }
  }
  const assignRemote = () => store.assign(ctx(off), remoteTarget(a2a))
  const outgoing = (id) => ({ ...remote(id), agentRef: a2a.agentRef })
  return {
    ...base,
    service: connect(),
    ctx,
    local,
    connect,
    store,
    sessions,
    registry,
    codex,
    assignRemote,
    outgoing,
  }
}

test('接入 · 登记和旧群迁移后按人分流，隔离意图和项目只读仅可用原 Codex，DSH 直达', async (t) => {
  const { service, ctx, runs, analysis, local, assignRemote, connect } = await group(t)
  const reader = ctx(read),
    writer = ctx(write),
    dsh = ctx(deep)
  assert.deepEqual(await service.list(reader), [])
  assert.deepEqual(await service.list(ctx(off)), [])
  assert.deepEqual(
    (await service.list(writer)).map((a) => a.kind),
    ['codex']
  )
  assert.deepEqual(
    (await service.list(dsh)).map((a) => a.kind),
    ['dsh']
  )
  assert.deepEqual(await connect({ dshFingerprint: () => undefined }).list(dsh), [])
  assert.deepEqual(await service.list({ ...writer, entry: 'phone' }), [])
  const analyze = (who, purpose) =>
    service.analyze(who, { purpose, requestId: purpose, text: '核实' })
  for (const [who, purpose] of [
    [reader, 'intent'],
    [reader, 'groupRead'],
    [writer, 'intent'],
  ]) {
    const events = await collect(service, who, analyze(who, purpose))
    assert.equal(events.at(-1).kind, 'analysis')
  }
  assert.equal(analysis.length, 3)
  await assert.rejects(analyze(writer, 'groupRead'))
  await assert.rejects(analyze(dsh, 'intent'))
  await assert.rejects(analyze(assignRemote(), 'intent'))
  await assert.rejects(service.run(reader, local(writer, 'write')))
  await assert.rejects(service.run(dsh, local(writer, 'write')))
  for (const who of [writer, dsh]) {
    const events = await collect(service, who, service.run(who, local(who, 'run')))
    assert.equal(events.at(-1).state, 'completed')
  }
  assert.deepEqual(
    runs.map((r) => r.access.agent.kind),
    ['codex', 'dsh']
  )
  assert.equal(runs.at(-1).access.dshFingerprint, fp)
})

test('接入 · 会话和图片只按原消息核实，缺校验器、借用他人会话、引用失效均拒绝', async (t) => {
  const { ctx, local, connect, store, sessions, runs, claims } = await group(t)
  const who = ctx(write),
    target = store.grant(who)
  const service = connect({
    validateImage: (sender, id, ref) =>
      sender.principal === write && id === 'next' && ref === 'img',
  })
  const sessionRef = sessions.bind(who, target, 'before', { threadId: 'thread', turnId: 'turn' })
  const req = { ...local(who, 'next'), sessionRef, imageRef: 'img' }
  await assert.rejects(connect().run(who, req))
  await assert.rejects(
    connect({ sessions: undefined }).run(who, { ...local(who, 'next'), sessionRef })
  )
  await assert.rejects(service.run(who, { ...req, sessionRef: 'thread' }))
  await assert.rejects(service.run(who, { ...req, requestId: 'other' }))
  assert.equal(claims.length, 0)
  const result = await collect(service, who, service.run(who, req))
  assert.equal(result.at(-1).state, 'completed')
  sessions.invalidate(who)
  await assert.rejects(service.run(who, { ...local(who, 'again'), sessionRef }))
  assert.equal(runs.length, 1)
})

test('接入 · 远程地址来自已核验的目标绑定，续办归属、确认和撤权均在外发前复核', async (t) => {
  const { assignRemote, connect, outgoing, prompts, runs, store, service } = await group(t)
  const who = assignRemote()
  const req = { ...outgoing('ask'), continuationRef: 'pending' }
  for (const destination of [
    undefined,
    (agent) => ({ ...agent, endpoint, revision: 0 }),
    (agent) => ({ ...agent, endpoint, fingerprint: 'bad' }),
    ...['https://name:pw@host/', 'https://host/?token=bad', 'http://host/'].map(
      (url) => (agent) => ({ ...agent, endpoint: url })
    ),
  ]) {
    assert.deepEqual(await connect({ destination }).list(who), [])
  }
  await assert.rejects(service.run(who, req))
  const linked = connect({
    validateContinuation: (c, r) => c.principal === off && r.continuationRef === 'pending',
  })
  await assert.rejects(linked.run(who, { ...req, continuationRef: 'bad' }))
  const run = await linked.run(who, req)
  const { request } = await until(() => prompts[0])
  assert.equal(request.destination, '知识库 · https://knowledge.example')
  assert.equal(request.text, req.text)
  assert.equal(runs.length, 0)
  await linked.decide(admin, run.runId, request.approvalId, 'allowOnce')
  const events = await collect(linked, who, run)
  assert.equal(events.at(-1).state, 'completed')
  assert.equal(runs.length, 1)
  assert.equal(runs[0].continuationRef, 'pending')
  assert.equal('root' in runs[0].access, false)
  assert.equal(JSON.stringify(runs[0].access).includes('tenant-A'), false)
  const next = await linked.run(who, outgoing('second'))
  const second = await until(() => prompts[1])
  store.revoke(who)
  await assert.rejects(linked.decide(admin, next.runId, second.request.approvalId, 'allowOnce'))
  await assert.rejects(linked.read(who, run.runId))
  linked.revoke((c) => c.principal === who.principal)
  assert.equal(runs.length, 1)
})

test('接入 · 写入等待中撤权不启动，关闭并重新验证实例也不恢复旧群授权', async (t) => {
  const { service, ctx, local, root, workspaces, store, registry, codex, journal, runs } =
    await group(t)
  const writer = ctx(write)
  const busy = workspaces.tryAcquire(root)
  const run = await service.run(writer, local(writer, 'queued'))
  store.revoke(writer)
  busy.release()
  await until(() => journal.lookup(writer, run.runId).state === 'rejected')
  assert.equal(runs.length, 0)
  assert.deepEqual(workspaces.holders(), [])
  const reader = ctx(read)
  registry.settings.setEnabled(admin, codex.agentRef, false)
  registry.settings.setEnabled(admin, codex.agentRef, true)
  await registry.settings.probe(admin, codex.agentRef)
  await assert.rejects(
    service.analyze(reader, { purpose: 'groupRead', requestId: 'again', text: '继续' })
  )
})
