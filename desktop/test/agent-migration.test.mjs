import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-rollback-')))
after(() => rmSync(dir, { recursive: true, force: true }))
const key = randomBytes(32).toString('hex')
// 旧版只从本地基线提交读取。隔离源码副本中可用 COWORK_ROLLBACK_REPO 指定原仓库。
const baseline = 'b5341eaca02c860c0413c31fb120a1c49b6f9df7'
const git = (...args) =>
  execFileSync('git', args, {
    cwd: process.env.COWORK_ROLLBACK_REPO || '..',
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  })
async function load(legacy) {
  const outfile = join(dir, legacy ? 'old.cjs' : 'current.cjs')
  await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export {Rooms, codec} from './src/room-store'
        export {History} from './src/history'
        export {AutoClient} from './src/auto-client'
        ${
          legacy
            ? ''
            : `export {GroupPolicyStore} from './src/agents/policy'
        export {manageGroups} from './src/agents/group-management'`
        }
      `,
    },
    outfile,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    bundle: true,
    define: {
      'process.env.DESK_TEST_HOME': JSON.stringify(dir),
      'process.env.DESK_TEST_VAULT': JSON.stringify(key),
    },
    plugins: [
      {
        name: 'isolated-rooms',
        setup(b) {
          b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
          b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            contents: 'export const app={isPackaged:false},safeStorage={}',
          }))
          if (legacy) {
            b.onLoad({ filter: /\.ts$/ }, ({ path }) => {
              const file = relative(process.cwd(), path).split(sep).join('/')
              if (file.startsWith('src/')) {
                return { contents: git('show', baseline + ':desktop/' + file), loader: 'ts' }
              }
            })
          }
        },
      },
    ],
  })
  return createRequire(import.meta.url)(outfile)
}
const current = await load(false)
const self = 'AAAAAAAA'
const read = 'BBBBBBBB'
const coder = 'CCCCCCCC'
const deep = 'DDDDDDDD'
const id = 'a'.repeat(32)
const project = 'orders-demo'
const fp = '2'.repeat(64)
const peers = [read, coder, deep]
const member = (device) => ({ device, name: device, key: device[0].repeat(87) + '=' })
const group = {
  id,
  self,
  project,
  privateKey: 'private',
  seed: '0'.repeat(64),
  signer: 'F'.repeat(87) + '=',
  directory: { entries: [self, ...peers].map(member), signature: 'K'.repeat(86) + '==' },
}
const agents = ['codex', 'dsh'].map((kind) => ({
  kind,
  agentRef: kind,
  revision: 1,
  version: '1.0',
  accountRef: 'private',
  fingerprint: kind,
  source: 'desktop',
  features: ['start', 'isolatedAnalysis'],
}))

function fixture(t, original = current) {
  const root = mkdtempSync(join(dir, 'group-'))
  const folder = join(root, 'work')
  mkdirSync(folder)
  const file = join(root, 'groups.v1.dat')
  const history = join(root, 'history.sqlite')
  const open = (lib, write = writeFileSync) =>
    new lib.Rooms(
      file,
      () => ({ device: self }),
      write,
      () => root
    )
  const first = open(original)
  first.save({ room: group, activate: true })
  first.allow(
    {
      id,
      devices: peers,
      autoRead: true,
      local: { path: folder, devices: [coder, deep], dsh: [deep] },
    },
    folder,
    fp
  )
  const rooms = open(current)
  let db
  function restart(confirm = async () => true) {
    db?.close()
    db = new DatabaseSync(join(root, 'agents.sqlite'))
    const policy = new current.GroupPolicyStore(db, current.codec, rooms)
    const groups = current.manageGroups({
      policy,
      rooms,
      enabled: () => true,
      confirm,
      invalidate() {},
      outbound: () => false,
      dshFingerprint: async () => fp,
      registry: {
        settings: { list: () => agents.map((a) => ({ ...a, definition: a, canDelegate: true })) },
        resolve: async (_, ref) => agents.find((a) => a.agentRef === ref),
      },
    })
    const off = (principal) => {
      const state = groups.list().find((r) => r.id === id)
      const { revision } = state.members.find((m) => m.principal === principal)
      return groups.change({ op: 'groupGrant', groupId: id, principal, revision, mode: 'off' })
    }
    return { policy, groups, off }
  }
  t.after(() => db?.close())
  return { rooms, open, restart, history, folder, file }
}

test('群迁移 · 清空旧名单时连续两次中断，改其他成员后不能恢复前两次撤销', async (t) => {
  const { rooms, restart } = fixture(t)
  const clear = rooms.allow
  rooms.allow = () => {
    throw Error('模拟写入失败')
  }
  for (const principal of [coder, deep]) {
    const { off, policy, groups } = restart()
    await assert.rejects(off(principal), /模拟写入失败/)
    assert.equal(policy.status(id), 'pending')
    assert.deepEqual(groups.decorate(rooms.list())[0].allowed, [])
  }
  rooms.allow = clear
  const { off, policy } = restart()
  await off(read)
  assert.equal(policy.status(id), 'active')
  for (const principal of peers) {
    assert.throws(() => policy.grant(policy.context(id, principal)), /未授权/)
  }
})

test('群迁移 · 恢复时列出保留的成员，取消或确认期间授权有变化则维持暂停', async (t) => {
  const { rooms, restart } = fixture(t)
  const clear = rooms.allow
  rooms.allow = () => {
    throw Error('模拟中断')
  }
  await assert.rejects(restart().off(coder), /模拟中断/)
  rooms.allow = clear

  const cancelled = restart(async (_, detail) => {
    assert.ok(detail.includes(read))
    assert.ok(detail.includes(deep))
    assert.ok(!detail.includes(coder))
    return false
  })
  const before = cancelled.policy.snapshot(id)
  await assert.rejects(cancelled.off(read), /已取消切换/)
  assert.deepEqual(cancelled.policy.snapshot(id), before)

  const stale = restart(async () => {
    stale.policy.disableAgent('dsh')
    return true
  })
  await assert.rejects(stale.off(read), /已变化/)
  assert.equal(stale.policy.status(id), 'pending')
  assert.deepEqual(stale.groups.decorate(rooms.list())[0].allowed, [])
  const resumed = restart()
  await resumed.off(read)
  assert.throws(() => resumed.policy.grant(resumed.policy.context(id, deep)), /未授权/)
})

test('群迁移 · 已切换群重新入群或读取旧版另设的名单，仅落盘一次且不写入旧授权', async (t) => {
  const { rooms, open, restart, file, folder } = fixture(t)
  const { policy, off } = restart()
  await off(coder)
  const switched = (scope) => policy.status(scope) !== 'unmigrated'
  const writes = []
  const managed = open(current, (path, raw) => {
    writeFileSync(path, raw)
    writes.push(rooms.list()[0])
  })
  rooms.allow({ id, devices: [coder], local: { devices: [coder], path: folder } }, folder)
  managed.save({ room: group, activate: true }, switched)
  assert.equal(writes[0].workdir, folder)
  policy.syncMembers(id)
  assert.throws(() => policy.grant(policy.context(id, coder)), /未授权/)
  policy.clear(id)
  rooms.forget(id)
  managed.save({ room: group, activate: true }, switched)
  assert.equal(writes.length, 2)
  for (const card of writes) {
    assert.deepEqual(card.allowed, [])
    assert.equal(card.local, undefined)
    assert.equal(card.autoRead, false)
  }
  const before = readFileSync(file)
  assert.throws(
    () =>
      managed.save({ room: group, activate: true }, () => {
        throw Error('损坏')
      }),
    /损坏/
  )
  assert.deepEqual(readFileSync(file), before)
})

test('回退演练 · 0.24.0 基线读写真实 v1 数据，保留历史和未切换群，不补发或重放', async (t) => {
  try {
    git('cat-file', '-e', baseline + '^{commit}')
  } catch (error) {
    if (process.env.COWORK_ROLLBACK_REPO) {
      throw error
    }
    return t.skip('未找到本地 0.24.0 基线，可用 COWORK_ROLLBACK_REPO 指定原仓库')
  }
  const original = await load(true)
  const { rooms, open, history, restart, folder } = fixture(t, original)
  const old = open(original)
  const unchanged = 'b'.repeat(32)
  old.save({ room: { ...group, id: unchanged }, activate: true })
  const prior = old.list().find((row) => row.id === unchanged)
  const message = { room: id, project, device: coder, id: 'd'.repeat(32) }
  const first = { ...message, id: 'c'.repeat(32) }
  assert.equal(old.check(first, true).local, true)
  const { policy, off } = restart()
  await off(deep)
  assert.equal(policy.grant(policy.context(id, read)).mode, 'groupRead')
  assert.equal(policy.grant(policy.context(id, coder)).mode, 'local')
  assert.throws(() => rooms.reserveAgent(id, coder, first.id), /重复/)
  rooms.reserveAgent(id, coder, message.id)
  const store = new current.History(history, current.codec)
  store.write(id, [
    {
      type: 'task',
      id: message.id,
      project,
      peer: coder,
      mine: false,
      text: '测试',
      at: Date.now(),
      result: '已处理',
      automation: 'ready',
      agentRevision: policy.context(id, coder).grantRevision,
    },
  ])
  store.close()
  await off(coder)
  const restored = old.list().find((row) => row.id === id)
  assert.equal(restored.autoRead, false)
  assert.deepEqual(restored.allowed, [])
  assert.equal(restored.local, undefined)
  assert.equal(restored.workdir, folder)
  assert.deepEqual(
    old.list().find((row) => row.id === unchanged),
    prior
  )
  for (const device of peers) {
    assert.throws(() => old.check({ ...message, device }), /未获/)
  }
  const legacyHistory = new original.History(history, original.codec)
  let rows = legacyHistory.read(id)
  assert.equal(rows[0].result, '已处理')
  const sent = []
  const client = new original.AutoClient(
    {},
    { channel: () => true, send: (_, data) => sent.push(data) },
    (edit) => {
      rows = edit(rows)
    }
  )
  client.policy(id, restored.allowed)
  client.restore(rows)
  client.flush()
  assert.deepEqual(sent, [], '回退后不能补发旧回复')
  assert.equal(rows[0].cancelled, true)
  legacyHistory.write(id, rows)
  legacyHistory.close()
  const newcomer = 'EEEEEEEE'
  const newer = structuredClone(group)
  newer.directory.entries.push(member(newcomer))
  old.save({ room: newer, activate: false })
  assert.deepEqual(old.list()[0].allowed, [])
  // 用户即便用旧程序再次显式授权，也不能重跑相同消息。重新升级不导入该名单。
  old.allow({ id, devices: [coder] })
  assert.throws(() => old.check(message, true), /重复/)
  const resumed = restart()
  rooms.save(
    { room: newer, activate: true },
    (scope) => resumed.policy.status(scope) !== 'unmigrated'
  )
  resumed.policy.syncMembers(id)
  assert.deepEqual(old.list()[0].allowed, [])
  assert.deepEqual(resumed.groups.decorate(rooms.list())[0].allowed, [read, newcomer])
  assert.throws(() => rooms.reserveAgent(id, coder, message.id), /重复/)
  const latest = new current.History(history, current.codec)
  assert.equal(latest.read(id)[0].cancelled, true)
  latest.close()
  t.diagnostic('0.24.0 ' + baseline.slice(0, 7) + ' → 当前代码 → 0.24.0 → 当前代码')
})

test('群上限 · 旧授权与按成员授权均受限，放宽不复活已撤权成员', async (t) => {
  const { rooms, restart } = fixture(t)
  const update = (revision, limit) => {
    const room = { ...group, directory: { ...group.directory, policy: { revision, limit } } }
    rooms.save({ room, activate: false })
  }
  const check = (device) => rooms.check({ room: id, project, device })
  update(1, 'read')
  assert.equal(check(read).local, false)
  for (const device of [coder, deep]) {
    assert.throws(() => check(device), /权限上限/)
  }
  assert.throws(
    () => rooms.allow({ id, devices: [coder], local: { devices: [coder], path: dir } }),
    (e) => e.reason === 'limit'
  )
  update(2, 'off')
  assert.throws(() => check(read), /权限上限/)
  assert.throws(() => update(1, 'full'))
  assert.throws(() => update(2, 'full'))
  assert.throws(() => rooms.save({ room: group, activate: true }))
  update(3, 'full')
  assert.ok(check(coder).local)
  const { policy, groups, off } = restart()
  await off(deep)
  const grant = (p) => policy.grant(policy.context(id, p))
  assert.equal(grant(coder).mode, 'local')
  const mcp = {
    server: 'library',
    revision: '1'.repeat(64),
    tools: [{ name: 'search', stamp: '2'.repeat(64) }],
  }
  const change = () =>
    groups.change({
      op: 'groupGrant',
      groupId: id,
      principal: read,
      revision: policy.context(id, read).grantRevision,
      mode: 'groupRead',
      mcp,
    })
  update(4, 'read')
  await assert.rejects(change(), /上限/)
  assert.deepEqual(groups.decorate(rooms.list())[0].allowed, [read])
  assert.throws(() => grant(coder), /上限/)
  update(5, 'tools')
  await change()
  assert.deepEqual(grant(read).mcp, mcp)
  assert.throws(() => grant(coder), /上限/)
  update(6, 'read')
  assert.throws(() => grant(read), /上限/)
  update(7, 'off')
  assert.deepEqual(groups.decorate(rooms.list())[0].allowed, [])
  await off(coder)
  update(8, 'full')
  const next = restart()
  assert.deepEqual(next.groups.decorate(rooms.list())[0].allowed, [read])
  assert.deepEqual(next.policy.grant(next.policy.context(id, read)).mcp, mcp)
  assert.throws(() => next.policy.grant(next.policy.context(id, deep)), /未授权/)
})
