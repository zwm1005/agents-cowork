import assert from 'node:assert/strict'
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { buildSync } from 'esbuild'

const dir = mkdtempSync(join(tmpdir(), 'cowork-agent-registry-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const outfile = join(dir, 'test.cjs')
buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: "export * from './src/agents/registry';export * from './src/agents/discovery'",
  },
  outfile,
  platform: 'node',
  target: 'node22',
  bundle: true,
})
const { createAgentRegistry, DiscoveryError, encryptedRegistry } = createRequire(import.meta.url)(
  outfile
)
const owner = { entry: 'local', principal: 'local-owner', scopeId: 'settings', grantRevision: 1 }
const group = { ...owner, entry: 'group' }
const phone = { ...owner, entry: 'phone' }
const codex = { kind: 'codex', label: 'Codex', source: 'desktop', networkRef: 'codex' }
const remote = { kind: 'a2a', label: '知识库', source: 'remote', bindingRef: 'binding-1' }
const defaults = { accountRef: 'account-1', version: '1.2.3', fingerprint: 'policy-1' }
const windows = process.platform === 'win32'
function executable() {
  const path = join(mkdtempSync(join(dir, 'program-')), windows ? 'codex.exe' : 'Agent CLI')
  // 仅读取和核验文件，不运行任何实际程序。
  copyFileSync(windows ? process.execPath : '/usr/bin/true', path)
  return path
}
function fixture(options = {}) {
  const path = executable()
  const driver = {
    inspect: async () => ({ ...defaults }),
    probe: async () => ({
      features: [
        'start',
        'stream',
        'isolatedAnalysis',
        'shared',
        'image',
        'approval',
        'cancel',
        'remoteText',
        'outboundConfirm',
        'taskQuery',
      ],
      delegationVerified: true,
      authenticated: true,
    }),
  }
  const config = {
    drivers: { codex: driver, claude: driver, dsh: driver, acp: driver, a2a: driver },
    programs: { codex: async () => path, dsh: async () => path },
    confirm: async () => true,
    authorizeSettings: (ctx) => ctx === owner,
    ...options,
  }
  const registry = createAgentRegistry(config)
  const check = async (definition) => {
    const { agentRef } = registry.settings.register(owner, definition)
    return registry.settings.probe(owner, agentRef)
  }
  return { ...registry, path, driver, check, config }
}

test('U02 只有受信本机设置可以操作，严格拒绝伪造来源和携带命令、URL 或凭据的登记', async () => {
  const { settings, resolve, path } = fixture()
  for (const forged of [phone, group, { ...owner }, { ...owner, entry: 'a2aInbound' }]) {
    assert.throws(() => settings.register(forged, codex), /本机设置/)
    assert.throws(() => settings.list(forged), /本机设置/)
  }
  for (const invalid of [
    { ...codex, path },
    { ...codex, kind: 'unknown' },
    { ...codex, source: 'cli', path: './codex' },
    { ...remote, token: 'secret' },
    { ...remote, path },
    { ...remote, url: 'https://example.org' },
    { ...remote, bindingRef: 'https://example.org' },
    { ...codex, kind: 'acp', source: 'custom', path, args: 'shell' },
  ]) {
    assert.throws(() => settings.register(owner, invalid), /请核对/)
  }
  const { agentRef } = settings.register(owner, codex)
  assert.throws(() => settings.register(owner, { ...codex, label: '重复' }), /重复/)
  await assert.rejects(settings.probe(phone, agentRef), /本机设置/)
  assert.throws(() => settings.update(group, agentRef, remote), /本机设置/)
  assert.throws(() => settings.setEnabled(group, agentRef, false), /本机设置/)
  assert.throws(() => settings.remove(phone, agentRef), /本机设置/)
  assert.equal(await resolve(owner, agentRef), undefined)
})

test('U02 本机先确认真实入口和参数，空目录最小环境握手。拒绝时不启动，列表只返回获准引用', async () => {
  let approved = false
  const previews = []
  const { driver, check, path, settings, list } = fixture({
    confirm: async (preview) => {
      previews.push(preview)
      preview.program.args.push('篡改参数')
      return approved
    },
  })
  const args = ['--flag', '原样保留 空格; $HOME']
  const input = {
    kind: 'acp',
    label: '自定义 Agent',
    source: 'custom',
    networkRef: 'direct',
    path,
    args,
  }
  const calls = []
  driver.probe = async (target, env) => {
    calls.push({ target, env, files: readdirSync(env.cwd) })
    return { features: ['start', 'approval', 'cancel'], delegationVerified: true }
  }
  const { agentRef, status } = await check(input)
  assert.equal(status, 'notConfirmed')
  assert.equal(calls.length, 0)
  approved = true
  assert.equal((await settings.probe(owner, agentRef)).status, 'ready')
  assert.equal(calls.length, 1)
  const [{ target, env, files }] = calls
  assert.deepEqual(files, [])
  assert.equal(env.env.HOME, env.cwd)
  assert.equal(env.env.PATH.includes(process.cwd()), false)
  assert.equal('CODEX_HOME' in env.env, false)
  assert.equal(existsSync(env.cwd), false)
  assert.deepEqual(target.program.args, args)
  assert.equal(previews[0].program.executable, realpathSync(path))
  assert.deepEqual(await list(phone, []), [])
  assert.deepEqual(await list(phone, [agentRef, 'missing', agentRef]), [
    { agentRef, kind: 'acp', label: input.label, features: ['start', 'cancel', 'approval'] },
  ])
})

test('U02 只读分析只保留明确验证的 Codex 能力，独立 CLI 不继承桌面共享，DSH 不继承图片', async () => {
  const { check, path, resolve, driver } = fixture()
  const desktop = await check(codex)
  const cli = await check({ ...codex, source: 'cli', label: 'CLI', path })
  const dsh = await check({ ...codex, kind: 'dsh', label: 'DSH', networkRef: 'dsh' })
  assert.notEqual(desktop.agentRef, cli.agentRef)
  for (const entry of ['board', 'a2aInbound']) {
    const ctx = { ...owner, entry }
    assert.deepEqual((await resolve(ctx, desktop.agentRef)).features, ['isolatedAnalysis'])
    assert.equal(await resolve(ctx, dsh.agentRef), undefined)
  }
  assert.ok((await resolve(group, desktop.agentRef)).features.includes('isolatedAnalysis'))
  assert.ok(!(await resolve(phone, cli.agentRef)).features.includes('shared'))
  assert.ok(!(await resolve(group, dsh.agentRef)).features.includes('image'))
  driver.probe = async () => ({ features: ['isolatedAnalysis'], delegationVerified: true })
  const { check: checkIsolated, resolve: read } = fixture({ drivers: { codex: driver } })
  const only = await checkIsolated(codex)
  assert.deepEqual((await read(group, only.agentRef)).features, ['isolatedAnalysis'])
  assert.equal(await read(phone, only.agentRef), undefined)
})

test('U05 独立 CLI 和桌面可单独或并存，旧协议被拒时不换来源', async () => {
  for (const sources of [['desktop'], ['cli'], ['desktop', 'cli']]) {
    const { driver, settings, check, path, resolve } = fixture()
    const seen = []
    let old = false
    driver.probe = async ({ definition }) => {
      seen.push(definition.source)
      if (old && definition.source === 'cli') {
        throw new DiscoveryError('unsupportedVersion')
      }
      return { features: ['start', 'cancel', 'resume', 'approval'], delegationVerified: true }
    }
    const ids = {}
    for (const source of sources) {
      const result = await check(
        source === 'desktop' ? codex : { ...codex, source, path, label: 'CLI' }
      )
      ids[source] = result.agentRef
      assert.equal((await resolve(group, result.agentRef)).source, source)
    }
    assert.deepEqual(seen, sources)
    if (ids.cli) {
      old = true
      const report = await settings.probe(owner, ids.cli)
      assert.equal(report.status, 'unsupportedVersion')
      assert.equal(await resolve(group, ids.cli), undefined)
      assert.equal(await resolve(phone, ids.cli), undefined)
      assert.deepEqual(seen, [...sources, 'cli'])
      if (ids.desktop) {
        assert.equal((await resolve(group, ids.desktop)).source, 'desktop')
      }
    }
  }
})

test('U02 OpenCode 固定 acp 参数。未验证拒绝工具或停止能力的程序仅限本机试跑', async () => {
  const { check, path, driver, resolve } = fixture()
  const seen = []
  driver.probe = async (target) => {
    seen.push(target.program.args)
    return { features: ['start', 'image', 'shared', 'approval'], delegationVerified: true }
  }
  for (const [kind, source] of [
    ['acp', 'opencode'],
    ['acp', 'qoder'],
    ['acp', 'workbuddy'],
    ['claude', 'cli'],
  ]) {
    const item = await check({ kind, source, label: source, path, networkRef: 'direct' })
    assert.equal(item.status, 'localOnly')
    assert.equal(await resolve(group, item.agentRef), undefined)
    assert.equal(await resolve(phone, item.agentRef), undefined)
    assert.deepEqual((await resolve(owner, item.agentRef)).features, ['start', 'approval'])
  }
  assert.deepEqual(seen, [['acp'], ['--acp'], ['--acp'], []])
})

test('U02 远程实例只留绑定引用，认证未经验证不可委托，凭据修订变化冻结旧实例', async () => {
  const { check, driver, resolve, settings } = fixture()
  const features = [
    'start',
    'remoteText',
    'outboundConfirm',
    'taskQuery',
    'approval',
    'shared',
    'history',
    'image',
  ]
  let authenticated = false
  driver.probe = async (target) => {
    assert.equal(target.program, undefined)
    return { features, delegationVerified: true, authenticated }
  }
  const item = await check(remote)
  assert.equal(item.canDelegate, false)
  assert.equal(await resolve(phone, item.agentRef), undefined)
  authenticated = true
  const ready = await settings.probe(owner, item.agentRef)
  assert.equal(ready.canDelegate, true)
  assert.deepEqual((await resolve(group, item.agentRef)).features, [
    'start',
    'remoteText',
    'outboundConfirm',
    'taskQuery',
  ])
  driver.inspect = async () => ({ ...defaults, fingerprint: 'credential-2' })
  assert.equal(await resolve(group, item.agentRef), undefined)
  assert.equal(settings.list(owner)[0].status, 'changed')
  driver.probe = async () => ({
    features: ['start', 'remoteText'],
    delegationVerified: true,
    authenticated: true,
  })
  assert.equal((await settings.probe(owner, item.agentRef)).status, 'handshakeFailed')
})

test('仅受限文字驱动可免工具审批，不能夹带续聊、工具或自定义程序', async () => {
  for (const source of ['cli', 'opencode', 'custom']) {
    const { driver, check, path, settings, resolve } = fixture()
    const features = ['start', 'cancel', 'stream']
    driver.probe = async () => ({ features, delegationVerified: true, textOnly: true })
    const row = await check({
      source,
      path,
      kind: source === 'cli' ? 'claude' : 'acp',
      label: '受限实例',
      networkRef: 'direct',
      ...(source === 'custom' ? { args: [] } : {}),
    })
    assert.equal(row.canDelegate, source !== 'custom')
    for (const extra of ['approval', 'resume', 'image']) {
      driver.probe = async () => ({
        features: [...features, extra],
        delegationVerified: true,
        textOnly: true,
      })
      assert.equal((await settings.probe(owner, row.agentRef)).canDelegate, false)
      assert.equal(await resolve(phone, row.agentRef), undefined)
    }
  }
})

test('U02 代理、版本、账号、本机文件或参数变化使缓存失效且修订递增', async () => {
  for (const change of [
    { version: '2.0' },
    { accountRef: 'next' },
    { fingerprint: 'proxy-2' },
    null,
  ]) {
    const { check, driver, resolve, settings, path } = fixture()
    const item = await check(codex)
    assert.equal((await resolve(group, item.agentRef)).revision, 1)
    if (change) {
      driver.inspect = async () => ({ ...defaults, ...change })
    } else {
      appendFileSync(path, 'changed')
    }
    assert.equal(await resolve(group, item.agentRef), undefined)
    assert.equal(settings.list(owner)[0].revision, 2)
    assert.equal(settings.list(owner)[0].status, 'changed')
  }
  const { check, path, resolve, settings } = fixture()
  const item = await check({
    kind: 'acp',
    label: '自定义',
    path,
    source: 'custom',
    networkRef: 'off',
    args: ['one'],
  })
  const updated = settings.update(owner, item.agentRef, { ...item.definition, args: ['two'] })
  assert.equal(updated.revision, item.revision + 1)
  assert.equal(await resolve(owner, item.agentRef), undefined)
})

test('U02 在确认窗口替换程序或重定向链接时，握手次数为零', async () => {
  const first = executable(),
    second = executable()
  const alias = join(dir, '入口')
  if (!windows) {
    symlinkSync(first, alias)
  }
  const { check, driver } = fixture({
    confirm: async () => {
      if (windows) {
        appendFileSync(first, 'new')
      } else {
        unlinkSync(alias)
        symlinkSync(second, alias)
      }
      return true
    },
  })
  let started = false
  driver.probe = async () => {
    started = true
    return { features: ['start'], delegationVerified: true }
  }
  const item = await check({ ...codex, source: 'cli', path: windows ? first : alias })
  assert.equal(item.status, 'changed')
  assert.equal(started, false)
})

test('U02 区分未安装、脚本包装器、握手异常和协议不兼容，诊断不返回原生错误', async () => {
  const { check, driver, path, settings } = fixture()
  const script = join(dir, 'script.exe')
  writeFileSync(script, '#!/bin/sh\necho COWORK', { mode: 0o700 })
  const cli = { ...codex, source: 'cli' }
  assert.equal((await check({ ...cli, path: join(dir, 'missing', 'codex.exe') })).status, 'missing')
  assert.equal((await check({ ...cli, label: 'script', path: script })).status, 'invalidProgram')
  driver.probe = async () => {
    throw Error('Bearer never-visible')
  }
  const item = await check({ ...cli, label: 'cli', path })
  assert.equal(item.status, 'handshakeFailed')
  assert.equal(item.compatible, false)
  assert.equal(JSON.stringify(settings.list(owner)).includes('never-visible'), false)
  driver.probe = async () => {
    throw new DiscoveryError('unsupportedVersion')
  }
  assert.equal((await settings.probe(owner, item.agentRef)).status, 'unsupportedVersion')
  await assert.rejects(settings.probe(owner, item.agentRef), /已停用/)
})

test('U02 缓存过期、停用和移除不自动复用授权，过期握手回包不能再次启用', async () => {
  let now = 1
  const { check, resolve, settings, driver } = fixture({ now: () => now, cacheMs: 10 })
  const { agentRef } = await check(codex)
  now += 10
  assert.equal(await resolve(owner, agentRef), undefined)
  assert.equal(settings.list(owner)[0].status, 'expired')
  const { promise, resolve: started } = Promise.withResolvers()
  driver.probe = async (_target, { signal }) => {
    started(signal)
    return new Promise(() => {})
  }
  const pending = settings.probe(owner, agentRef)
  const signal = await promise
  assert.equal(settings.list(owner)[0].status, 'checking')
  await assert.rejects(settings.probe(owner, agentRef), /正在检测/)
  settings.setEnabled(owner, agentRef, false)
  await assert.rejects(pending, /实例已变更/)
  assert.equal(signal.aborted, true)
  assert.equal(settings.setEnabled(owner, agentRef, true).status, 'pending')
  assert.equal(await resolve(group, agentRef), undefined)
  settings.remove(owner, agentRef)
  assert.deepEqual(settings.list(owner), [])
})

test('U02 加密登记重启后保留实例，能力需重新检测，损坏文件不覆盖', async () => {
  const secret = randomBytes(32)
  const vault = () => ({
    seal(raw) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', secret, iv)
      const body = Buffer.concat([cipher.update(raw), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), body])
    },
    open(raw) {
      const decipher = createDecipheriv('aes-256-gcm', secret, raw.subarray(0, 12))
      decipher.setAuthTag(raw.subarray(12, 28))
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString()
    },
  })
  const file = join(dir, 'registry.dat')
  const { check, config } = fixture({ storage: encryptedRegistry(file, vault, writeFileSync) })
  const { agentRef } = await check(remote)
  assert.ok(!readFileSync(file, 'utf8').includes(remote.bindingRef))
  const { settings, resolve } = createAgentRegistry(config)
  assert.equal(await resolve(group, agentRef), undefined)
  assert.equal((await settings.probe(owner, agentRef)).revision, 1)
  assert.equal((await resolve(group, agentRef)).agentRef, agentRef)
  settings.setEnabled(owner, agentRef, false)
  assert.equal(createAgentRegistry(config).settings.list(owner)[0].status, 'disabled')
  writeFileSync(file, 'invalid')
  assert.throws(() => createAgentRegistry(config))
  assert.equal(readFileSync(file, 'utf8'), 'invalid')
})

test('U02 仅更名保留绑定，持久化失败时也要阻断已有的可执行缓存', async () => {
  let fail = false
  const storage = {
    read: () => ({ version: 1, agents: [] }),
    write: () => {
      if (fail) {
        throw Error('磁盘不可写')
      }
    },
  }
  const { check, settings, resolve } = fixture({ storage })
  const { agentRef } = await check(remote)
  const original = await resolve(group, agentRef)
  const label = '项目知识库'
  settings.update(owner, agentRef, { ...remote, label })
  assert.deepEqual(await resolve(group, agentRef), { ...original, label })
  fail = true
  assert.throws(() => settings.setEnabled(owner, agentRef, false), /磁盘不可写/)
  assert.equal(await resolve(group, agentRef), undefined)
  assert.equal(await resolve(owner, agentRef), undefined)
})
