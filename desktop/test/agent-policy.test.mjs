import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-policy-')))
after(() => rmSync(dir, { recursive: true, force: true }))
const outfile = join(dir, 'policy.cjs')
await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
    export * from './src/agents/policy'
    export * from './src/agents/bindings'
    export { Rooms, codec } from './src/room-store'
    export { History } from './src/history'`,
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile,
  // 仅在本次编译的夹具内使用临时密钥。禁止触碰用户配置和系统钥匙串。
  define: {
    'process.env.DESK_TEST_HOME': JSON.stringify(dir),
    'process.env.DESK_TEST_VAULT': JSON.stringify(randomBytes(32).toString('hex')),
  },
  plugins: [
    {
      name: 'no-electron',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export const app = {isPackaged:false}, safeStorage = {}',
        }))
      },
    },
  ],
})
const {
  Rooms,
  History,
  codec,
  GroupPolicyStore,
  SessionBindings,
  previewGroupMigration,
  compareGroupGrants,
  localTarget,
  remoteTarget,
  groupReadTarget,
  verifiedLegacyBinding,
} = createRequire(import.meta.url)(outfile)
const self = 'AAAAAAAA'
const read = 'BBBBBBBB'
const coder = 'CCCCCCCC'
const deep = 'DDDDDDDD'
const off = 'EEEEEEEE'
const id = 'a'.repeat(32)
const key = (char) => char.repeat(87) + '='
const peers = [read, coder, deep]
const codex = {
  kind: 'codex',
  source: 'desktop',
  agentRef: randomUUID(),
  revision: 1,
  version: '0.11',
  accountRef: 'my-private-account',
  fingerprint: 'trusted-program',
}
const cli = { ...codex, source: 'cli', agentRef: randomUUID() }
const dsh = { ...codex, agentRef: randomUUID(), kind: 'dsh', dshFingerprint: '2'.repeat(64) }
const service = { ...codex, agentRef: randomUUID(), kind: 'a2a', source: 'remote' }
const sources = { codexEnabled: true, windows: false, codex, dsh }
const certificate = (device) => ({ device, name: device, key: key(device[0]) })
const project = 'orders-demo'
function fixture(t, autoRead = false) {
  const root = mkdtempSync(join(dir, 'test-'))
  const work = join(root, 'work')
  mkdirSync(work)
  const file = join(root, 'groups.v1.dat')
  const rooms = new Rooms(
    file,
    () => ({ device: self }),
    writeFileSync,
    () => root
  )
  const room = {
    id,
    project,
    self,
    privateKey: 'private',
    signer: key('F'),
    seed: '0'.repeat(64),
    directory: {
      entries: [self, ...peers, off].map(certificate),
      signature: 'K'.repeat(86) + '==',
    },
  }
  rooms.save({ room, activate: true })
  rooms.allow(
    {
      id,
      autoRead,
      devices: autoRead ? [...peers, off] : peers,
      local: { path: work, devices: [coder, deep], dsh: [deep] },
    },
    work,
    dsh.dshFingerprint
  )
  const database = join(root, 'agent.sqlite')
  const db = new DatabaseSync(database)
  t.after(() => db.close())
  const policies = new GroupPolicyStore(db, codec, rooms)
  const sessions = new SessionBindings(db, codec)
  const migrate = () => {
    const { snapshot } = previewGroupMigration(rooms, id, sources)
    policies.stage(id, sources, snapshot)
    rooms.allow({ id, devices: [] })
    policies.activate(id)
  }
  const current = (device) => policies.context(id, device)
  return { rooms, room, db, database, file, work, root, policies, sessions, migrate, current }
}

test('旧群迁移 · 读取现有 Rooms，预览不写文件、不占消息额度，单独的目录偏好没有执行权', (t) => {
  const { rooms, file, work, root } = fixture(t)
  const old = readFileSync(file)
  for (let i = 0; i < 10; i++) {
    const { snapshot, blocked } = previewGroupMigration(rooms, id, sources)
    assert.deepEqual(blocked, [])
    assert.deepEqual(
      snapshot.members.map((m) => m.target),
      [
        groupReadTarget(codex, root),
        localTarget(codex, work),
        localTarget(dsh, work, dsh.dshFingerprint),
        undefined,
      ]
    )
    assert.equal(snapshot.workdir, work)
    assert.equal(snapshot.autoRead, undefined)
  }
  assert.deepEqual(readFileSync(file), old)
  rooms.allow({ id, devices: [coder], workdir: work })
  const { snapshot } = previewGroupMigration(rooms, id, sources)
  assert.equal(snapshot.workdir, work)
  assert.deepEqual(snapshot.members[1].target, groupReadTarget(codex, root))
})

test('旧群迁移 · 暂停状态、平台差异、CLI 来源、DSH 指纹和目录替换均不借用其他授权', (t) => {
  const { rooms, work } = fixture(t)
  const preview = (patch) => previewGroupMigration(rooms, id, { ...sources, ...patch })
  assert.deepEqual(preview({ codexEnabled: false }).blocked, peers)
  assert.deepEqual(preview({ codexEnabled: false, windows: true }).blocked, [read, coder])
  assert.deepEqual(preview({ codex: cli }).blocked, [read, coder])
  const changed = preview({ dsh: { ...dsh, dshFingerprint: '3'.repeat(64) } })
  assert.deepEqual(changed.blocked, [deep])
  assert.equal(changed.snapshot.members[2].target, undefined)
  renameSync(work, work + '-old')
  mkdirSync(work)
  assert.deepEqual(preview({}).blocked, [coder, deep])
})

test('快照 · 改派、扩大项目权限和新增自动补入都须显式确认，伪造的预览不可提交', (t) => {
  const { rooms, policies } = fixture(t)
  const { snapshot } = previewGroupMigration(rooms, id, sources)
  const changed = structuredClone(snapshot)
  changed.members[0].target = changed.members[1].target
  changed.members[1].target = remoteTarget(service)
  changed.autoRead = snapshot.members[0].target
  assert.equal(compareGroupGrants(snapshot, snapshot).expanded, false)
  assert.deepEqual(compareGroupGrants(snapshot, changed), {
    added: [read, coder],
    removed: [read, coder],
    autoReadAdded: true,
    expanded: true,
  })
  assert.throws(() => policies.stage(id, sources, changed), /预览/)
  rooms.allow({ id, devices: [read] })
  assert.throws(() => policies.stage(id, sources, snapshot), /预览/)
  assert.equal(policies.status(id), 'unmigrated')
})

test('切换 · 重启时待激活范围不工作，旧版授权未清时拒绝启用，授权行丢失不重新导入', (t) => {
  const { rooms, db, database, policies, current, work } = fixture(t)
  const { snapshot } = previewGroupMigration(rooms, id, sources)
  policies.stage(id, sources, snapshot)
  const second = new DatabaseSync(database)
  t.after(() => second.close())
  const resumed = new GroupPolicyStore(second, codec, rooms)
  assert.equal(resumed.status(id), 'pending')
  assert.throws(() => current(coder), /正在迁移/)
  assert.throws(() => resumed.activate(id), /旧版/)
  assert.throws(() => resumed.stage(id, sources, snapshot))
  rooms.allow({ id, devices: [] })
  resumed.activate(id)
  assert.equal(policies.status(id), 'active')
  assert.equal(policies.grant(current(coder)).root, work)
  for (const value of [work, codex.agentRef, codex.accountRef, dsh.dshFingerprint]) {
    assert.equal(readFileSync(database).includes(value), false)
  }
  rooms.allow({ id, devices: [coder] })
  assert.throws(() => current(coder), /旧版/)
  db.exec('DELETE FROM agent_group_policy')
  assert.throws(() => resumed.status(id), /缺少/)
  const latest = previewGroupMigration(rooms, id, sources)
  assert.throws(() => resumed.stage(id, sources, latest.snapshot))
})

test('群授权 · 实例、账号、项目、驱动及工作区逐项复核，目录失效也能撤权', (t) => {
  const { migrate, current, policies, work } = fixture(t)
  migrate()
  const ctx = current(coder)
  const target = policies.grant(ctx)
  const req = {
    target: 'local',
    agentRef: codex.agentRef,
    requestId: 'req',
    text: '请核对',
    workspaceRef: target.workspaceRef,
  }
  assert.deepEqual(
    policies.resolve(ctx, { ...codex, label: '改名', features: ['start'] }, req),
    target
  )
  for (const patch of [
    { agentRef: randomUUID() },
    { source: 'cli' },
    { kind: 'dsh' },
    { revision: 2 },
    { accountRef: 'other' },
    { version: '0.12' },
    { fingerprint: 'changed' },
  ]) {
    assert.throws(() => policies.resolve(ctx, { ...codex, ...patch }, req), /已变更/)
  }
  assert.throws(() => policies.resolve(ctx, undefined))
  assert.throws(() => policies.resolve(current(deep), { ...dsh, dshFingerprint: '0'.repeat(64) }))
  assert.throws(() => policies.resolve({ ...ctx, entry: 'phone' }, codex, req))
  assert.throws(() => policies.resolve(current(read), codex, req))
  assert.throws(() => policies.resolve(current(off), codex, req))
  assert.throws(() => policies.resolve(ctx, codex, { ...req, workspaceRef: 'other' }))
  assert.throws(() => policies.resolve(ctx, codex, { ...req, agentRef: cli.agentRef }))
  assert.throws(() => policies.assign(ctx, { ...target, workspaceRef: '0'.repeat(64) }))
  renameSync(work, work + '-old')
  mkdirSync(work)
  assert.throws(() => policies.resolve(ctx, codex, req))
  policies.revoke(ctx)
  assert.throws(() => policies.grant(current(coder)))
})

test('群授权 · 改派远程服务只允许对应的文字请求，凭据轮换使授权失效，不依赖旧目录', (t) => {
  const { migrate, current, policies, work, sessions } = fixture(t)
  migrate()
  const old = current(coder)
  const target = remoteTarget(service)
  const ctx = policies.assign(old, target)
  const req = { target: 'remoteText', agentRef: service.agentRef, requestId: 'new', text: '请核对' }
  rmSync(work, { recursive: true })
  assert.deepEqual(policies.resolve(ctx, service, req), target)
  assert.equal('root' in target, false)
  assert.throws(() => policies.assign(old, target))
  assert.throws(() => policies.resolve(old, codex))
  assert.throws(() => policies.resolve(ctx, { ...service, revision: 2 }, req))
  for (const key of ['workspaceRef', 'imageRef', 'sessionRef', 'root']) {
    assert.throws(() => policies.resolve(ctx, service, { ...req, [key]: 'bad' }))
    assert.throws(() => policies.assign(ctx, { ...target, [key]: 'bad' }))
  }
  assert.throws(() => sessions.bind(ctx, target, 'private'))
  assert.throws(() => remoteTarget(codex))
})

test('群授权 · 只为新签名成员自动补入只读，撤权重启或成员再同步均不恢复旧授权', (t) => {
  const { migrate, policies, current, rooms, room, db } = fixture(t, true)
  migrate()
  const ctx = current(read)
  policies.revoke(ctx)
  const newcomer = 'F0000000'
  room.directory.entries.push(certificate(newcomer))
  rooms.save({ room, activate: false })
  const restored = new GroupPolicyStore(db, codec, rooms)
  restored.syncMembers(id)
  restored.syncMembers(id)
  assert.equal(policies.grant(current(newcomer)).mode, 'groupRead')
  assert.throws(() => restored.grant(current(read)))
  assert.throws(() => restored.grant(ctx))
  assert.throws(() => current(self))
  rooms.forget(id)
  assert.throws(() => current(newcomer))
})

test('会话隔离 · 重启续接只认同一入口、成员、版本、实例、账号和工作区，拒绝重放或原线程变化', (t) => {
  const { migrate, policies, current, sessions, db, database, work, root } = fixture(t)
  migrate()
  const ctx = current(coder)
  const target = policies.resolve(ctx, codex)
  const native = { threadId: randomUUID(), turnId: randomUUID() }
  const ref = sessions.bind(ctx, target, 'q1', native)
  const restored = new SessionBindings(db, codec)
  assert.deepEqual(restored.lookup(ctx, target, ref).native, native)
  assert.equal(readFileSync(database).includes(native.threadId), false)
  assert.equal(restored.lookup(ctx, target, native.threadId), undefined)
  for (const patch of [
    { entry: 'local' },
    { entry: 'phone' },
    { scopeId: 'other' },
    { principal: deep },
    { grantRevision: 2 },
  ]) {
    assert.equal(restored.lookup({ ...ctx, ...patch }, target, ref), undefined)
  }
  for (const other of [
    localTarget(cli, work),
    localTarget(codex, root),
    localTarget({ ...codex, revision: 2 }, work),
    localTarget({ ...codex, accountRef: 'other' }, work),
    localTarget({ ...cli, kind: 'claude' }, work),
    localTarget(dsh, work, dsh.dshFingerprint),
    groupReadTarget(codex, root),
  ]) {
    assert.equal(restored.lookup(ctx, other, ref), undefined)
  }
  assert.throws(() => sessions.bind(ctx, target, 'q2', { ...native, threadId: randomUUID() }, ref))
  const child = restored.bind(ctx, target, 'q2', { ...native, turnId: randomUUID() }, ref)
  assert.equal(sessions.byMessage(ctx, target, 'q2').sessionRef, child)
  assert.equal(sessions.byMessage(ctx, target, 'q2').first, 'q1')
  policies.revoke(ctx)
  const again = policies.assign(current(coder), target)
  assert.equal(sessions.lookup(again, target, ref), undefined)
  assert.throws(() => sessions.bind(again, target, 'q3', native, ref))
  sessions.invalidate(ctx)
  assert.equal(sessions.byMessage(ctx, target, 'q2'), undefined)
  assert.throws(() => sessions.bind(again, target, 'q1', native))
})

test('会话隔离 · 只读和群内 DeepSeek 可以关联追问，不能恢复原生会话或借用个人历史', (t) => {
  const { migrate, policies, current, sessions } = fixture(t)
  migrate()
  for (const device of [read, deep]) {
    const ctx = current(device)
    const target = policies.grant(ctx)
    assert.throws(() => sessions.bind(ctx, target, 'first', { threadId: 'private' }))
    const ref = sessions.bind(ctx, target, 'first')
    assert.equal(sessions.lookup(ctx, target, ref).native, undefined)
    if (device === deep) {
      assert.equal(sessions.lookup({ ...ctx, entry: 'phone' }, target, ref), undefined)
    } else {
      assert.throws(() => sessions.bind({ ...ctx, entry: 'local' }, target, 'personal'))
    }
    assert.throws(() => sessions.bind({ ...ctx, entry: 'board' }, target, 'board'))
  }
})

test('旧绑定 · 使用真实 History 只读核验两种 Codex 格式，无证明、未知字段或重授权均不能复用', (t) => {
  const { migrate, policies, current, work } = fixture(t)
  migrate()
  const ctx = current(coder)
  const target = policies.grant(ctx)
  const history = new History(':memory:', codec)
  t.after(() => history.close())
  const msg = 'b'.repeat(32)
  const native = { threadId: randomUUID(), turnId: randomUUID() }
  history.write(id, [
    {
      type: 'task',
      id: msg,
      project,
      peer: coder,
      mine: false,
      text: '排查',
      at: Date.now(),
      result: '已处理',
      threadId: native.threadId,
    },
  ])
  const check = (verify = () => true, context = ctx, selected = target) =>
    verifiedLegacyBinding(history, context, selected, project, msg, verify)
  const old = { device: coder, root: work, ...native }
  history.bind(id, msg, old)
  assert.equal(
    check(() => false),
    undefined
  )
  assert.deepEqual(check().native, native)
  assert.deepEqual(history.binding(id, msg), old)
  assert.equal(check(undefined, { ...ctx, grantRevision: 2 }), undefined)
  assert.equal(check(undefined, ctx, localTarget(cli, work)), undefined)
  history.remember({ room: id, id: msg, device: coder }, { root: work, local: true }, native)
  assert.deepEqual(check(), { messageId: msg, first: msg, native })
  for (const patch of [
    { device: deep },
    { root: 'other' },
    { kind: 'unknown' },
    { threadId: 'unknown' },
  ]) {
    history.bind(id, msg, { ...old, ...patch })
    assert.equal(check(), undefined)
  }
})

test('历史按成员授权 · 只隔离冲突的 MCP，不影响读取和其他实例的停用', (t) => {
  const { migrate, policies, current, db, root } = fixture(t, true)
  migrate()
  const vault = codec()
  const row = db.prepare('SELECT body FROM agent_group_policy WHERE scope=?').get(id)
  const old = JSON.parse(vault.open(Buffer.from(row.body)))
  const stamp = '1'.repeat(64)
  const grant = { server:'cowork',revision:stamp,tools:[{name:'lookup',stamp}] }
  old.snapshot.members.find((m) => m.principal === read).target.mcp = grant
  old.snapshot.autoRead.mcp = { ...grant, server:'cowork_desk_custom' }
  db.prepare('UPDATE agent_group_policy SET body=? WHERE scope=?')
    .run(vault.seal(JSON.stringify(old)), id)
  assert.equal(policies.status(id),'active')
  assert.deepEqual(policies.grant(current(read)),groupReadTarget(codex,root))
  assert.equal(policies.snapshot(id).autoRead.mcp, undefined)
  assert.throws(() => groupReadTarget(codex,root,grant))
  policies.disableAgent(dsh.agentRef)
  assert.throws(() => policies.grant(current(deep)))
  assert.equal(policies.grant(current(read)).mode,'groupRead')
})
