import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  realpathSync,
  writeFileSync,
  renameSync,
  readFileSync,
} from 'node:fs'
import { resolve, join } from 'node:path'

mkdirSync('test-output', { recursive: true })
const tmp = mkdtempSync(resolve('test-output', 'room-unit-'))
const file = join(tmp, 'durable.cjs')
async function load() {
  try {
    await build({
      stdin: {
        contents:
          "export {setGroupMode} from './src/membership'; export * from './src/durable'; export { Rooms } from './src/room-store'",
        resolveDir: process.cwd(),
      },
      plugins: [
        {
          name: 'isolated-vault',
          setup(context) {
            context.onResolve({ filter: /^electron$/ }, () => ({
              path: 'electron',
              namespace: 'test',
            }))
            context.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
              contents: 'export const safeStorage = {}; export const app = { isPackaged: false }',
            }))
          },
        },
      ],
      define: {
        'process.env.DESK_TEST_HOME': JSON.stringify(tmp),
        'process.env.DESK_TEST_VAULT': JSON.stringify('cd'.repeat(32)),
      },
      outfile: file,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      bundle: true,
    })
    return createRequire(import.meta.url)(file)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
const { setGroupMode, createRoom, keys, admit, welcome, valid, verifyLocal, Rooms } = await load()

test('常驻群 · 成员身份与群主签名、群编号、项目和设备密钥相互绑定', async () => {
  const first = await createRoom('orders-demo', 'AA000001', '群主')
  const second = await keys()
  const device = 'AA000002'
  const owner = await admit(first, { device, name: '测试', key: second.public })
  await verifyLocal(owner)
  const record = welcome(owner)
  assert.deepEqual(Object.keys(record).sort(), ['directory', 'id', 'project', 'seed', 'signer'])
  const guest = { ...record, self: device, privateKey: second.private }
  await verifyLocal(guest)
  await assert.rejects(verifyLocal({ ...guest, privateKey: first.privateKey }))
  await assert.rejects(verifyLocal({ ...guest, ownerKey: first.ownerKey }))
  const other = await createRoom('orders-demo', 'BB000001', '组长')
  for (const changes of [
    { project: 'other' },
    { seed: other.seed },
    { id: other.id },
    { signer: other.signer },
  ]) {
    assert.equal(await valid({ ...guest, ...changes }, guest.directory), false)
  }
  for (const changes of [
    { device: 'AA000003' },
    { name: '新人' },
    { key: other.directory.entries[0].key },
  ]) {
    const modified = structuredClone(guest.directory)
    Object.assign(modified.entries[1], changes)
    assert.equal(await valid(guest, modified), false)
  }
  await assert.rejects(admit(guest, other.directory.entries[0]))
})

test('常驻群 · 保留离线成员位置，拒绝重复昵称、设备和公钥并限制八人', async () => {
  let room = await createRoom('orders-demo', 'AA000001', 'Owner')
  const guest = { device: 'AA000002', name: '测试', key: (await keys()).public }
  for (const changes of [
    { device: room.self },
    { name: 'owner' },
    { key: room.directory.entries[0].key },
  ]) {
    await assert.rejects(admit(room, { ...guest, ...changes }))
  }
  for (let i = 2; i <= 8; i++) {
    room = await admit(room, {
      device: 'AA00000' + i,
      name: '同事' + i,
      key: (await keys()).public,
    })
  }
  assert.equal(room.directory.entries.length, 8)
  await verifyLocal(room)
  await assert.rejects(admit(room, { ...guest, device: 'AA000009' }))
})

test('常驻群 · 授权随群保留，重启防重，目录替换、跨项目与非授权设备被拒绝', async (t) => {
  const base = realpathSync(mkdtempSync(resolve('test-output', 'permissions-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const path = join(base, 'repo')
  mkdirSync(path)
  const project = 'team-demo'
  const device = '1234ABCD'
  const self = 'FF001122'
  const owner = await createRoom(project, self, '本机')
  const room = await admit(owner, { device, name: '开发', key: (await keys()).public })
  const file = join(base, 'groups.v1.dat')
  const load = () =>
    new Rooms(
      file,
      () => ({ device: self }),
      writeFileSync,
      () => path
    )
  const store = load()
  const id = room.id
  const job = { room: id, device, project, id: 'e'.repeat(32), text: '请核对余额' }
  store.save({ room, activate: true })
  assert.deepEqual(store.check(job), { root: path, local: false })
  store.allow({ id, devices: [] })
  assert.throws(() => store.check(job, true))
  for (const target of [self, '5678ABCD']) {
    assert.throws(() => store.allow({ id, devices: [target] }))
  }
  store.allow({ id, devices: [device] })
  assert.throws(() => store.check(job, true, false), /Codex/)
  assert.deepEqual(store.check(job, true), { root: path, local: false })
  assert(!readFileSync(file, 'utf8').includes(room.seed))
  const restarted = load()
  assert.deepEqual(restarted.list()[0].allowed, [device])
  assert.equal(restarted.list()[0].auto, true)
  assert.throws(() => restarted.check(job, true), /重复消息/)
  assert.throws(() => restarted.check({ ...job, project: 'other' }))
  assert.throws(() => restarted.check({ ...job, device: '5678ABCD' }))
  for (let i = 1; i < 8; i++) {
    restarted.check({ ...job, id: String(i).repeat(32) }, true)
  }
  assert.throws(() => restarted.check({ ...job, id: '9'.repeat(32) }, true), /频繁/)
  renameSync(path, path + '-old')
  mkdirSync(path)
  assert.throws(() => restarted.check(job))
  restarted.allow({ id, devices: [device] })
  assert.deepEqual(restarted.check(job), { root: path, local: false })
  const work = join(base, 'work')
  mkdirSync(work)
  const local = { path: work, devices: [device] }
  assert.throws(() => restarted.allow({ id, devices: [], local }, work))
  assert.throws(() => restarted.allow({ id, devices: [device], local }))
  assert.throws(() => restarted.allow({ id, devices: [device], workdir: work }))
  restarted.allow({ id, devices: [device], workdir: work }, work)
  assert.equal(load().list()[0].workdir, work)
  assert.deepEqual(load().check(job), { root: path, local: false })
  restarted.allow({ id, devices: [device], local })
  assert.deepEqual(load().check(job), { root: work, local: true })
  assert.throws(() => load().check(job, false, false), /Codex/)
  const deep = { ...local, dsh: [device] }
  assert.throws(() => restarted.allow({ id, devices: [device], local: deep }))
  assert.throws(() =>
    restarted.allow(
      { id, devices: [device], local: { ...deep, dsh: [self] } },
      work,
      'c'.repeat(64)
    )
  )
  restarted.allow({ id, devices: [device], local: deep }, work, 'c'.repeat(64))
  assert.deepEqual(load().list()[0].local, deep)
  assert.equal(load().check(job, false, false).dshFingerprint, 'c'.repeat(64))
  assert.deepEqual(load().check(job), { root: work, local: true, dshFingerprint: 'c'.repeat(64) })
  restarted.allow({ id, devices: [device], local })
  assert.deepEqual(load().check(job), { root: work, local: true })
  renameSync(work, work + '-old')
  mkdirSync(work)
  assert.throws(() => load().check(job))
  restarted.allow({ id, devices: [] })
  assert.deepEqual(load().list()[0].allowed, [])
  assert.throws(() => load().check(job))
})

test('不同旧项目的群可同时列出，改名保留群和授权，拒绝替换签名身份', async (t) => {
  const base = realpathSync(mkdtempSync(resolve('test-output', 'old-group-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const self = 'ABC12345'
  const store = new Rooms(
    join(base, 'records'),
    () => ({ device: self }),
    writeFileSync,
    () => base
  )
  const original = await createRoom('team-x', self, '旧名')
  const next = await createRoom('team-y', self, '乙组')
  const device = 'F0123456'
  const room = await admit(original, { device, name: '同事', key: (await keys()).public })
  store.save({ room, activate: true })
  store.allow({ id: room.id, devices: [device] })
  store.save({ room: next, activate: true })
  store.save({ room: { ...room, title: '联调', aliases: { [self]: '新名' } }, activate: false })
  const [x, y] = store.list()
  assert.equal(x.title, '联调')
  assert.equal(x.name, '新名')
  assert.deepEqual(x.allowed, [device])
  assert.equal(y.auto, true)
  assert.equal(y.name, '乙组')
  const saved = store.get(x.id)
  await verifyLocal(saved)
  assert.throws(() => store.save({ room: { ...saved, project: 'team-y' }, activate: false }))
  const tampered = structuredClone(saved)
  tampered.directory.entries[0].name = '改动签名名单'
  assert.throws(() => store.save({ room: tampered, activate: false }))
})

test('群默认授权 · 新成员只读，本机权限不扩散，关闭两项后重启和扩群仍关闭', async (t) => {
  const base = realpathSync(mkdtempSync(resolve('test-output', 'defaults-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const self = 'AA000001'
  const load = () =>
    new Rooms(
      join(base, 'groups'),
      () => ({ device: self }),
      writeFileSync,
      () => base
    )
  let room = await createRoom('orders-demo', self, '组长')
  const { id, project } = room
  const [created] = load().save({ room, activate: true })
  assert(created.auto && created.autoRead)
  assert.deepEqual(created.allowed, [])
  const add = async (n) => {
    room = await admit(room, {
      name: '同事' + n,
      device: 'AA00000' + n,
      key: (await keys()).public,
    })
    return load().save({ room, activate: false })[0]
  }
  const first = 'AA000002'
  const job = { room: id, project, device: first }
  assert.deepEqual((await add(2)).allowed, [first])
  assert.deepEqual(load().check(job), { root: base, local: false })
  assert.throws(() => load().allow({ id, devices: [], autoRead: true }))
  load().allow({ id, devices: [first], autoRead: true, local: { path: base, devices: [first] } })
  const joined = await add(3)
  assert.deepEqual(joined.allowed, [first, 'AA000003'])
  assert.deepEqual(joined.local.devices, [first])
  assert.equal(load().check(job).local, true)
  assert.equal(load().check({ ...job, device: 'AA000003' }).local, false)
  load().allow({ id, devices: [first] })
  assert.deepEqual((await add(4)).allowed, [first])
  load().auto({ id, enabled: false })
  load().allow({ id, devices: [] })
  await add(5)
  const [reopened] = load().save({ room, activate: true })
  assert(!reopened.auto && !reopened.autoRead)
  assert.deepEqual(reopened.allowed, [])
  assert.throws(() => load().check(job))
})

test('按群执行 · 从旧名单升级先暂停，新增成员沿用群模式，重启、换权限和换工具不复用旧请求', async (t) => {
  const base = realpathSync(mkdtempSync(resolve('test-output', 'mode-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const file = join(base, 'groups.dat')
  const self = 'FF001122',
    first = 'AA000001',
    second = 'BB000002',
    project = 'sample'
  const load = () =>
    new Rooms(
      file,
      () => ({ device: self }),
      writeFileSync,
      () => base
    )
  const store = load()
  let room = await createRoom(project, self, '本人')
  const id = room.id
  const save = () => store.save({ room, activate: true })[0]
  const add = async (device) => {
    room = await admit(room, { device, name: device, key: (await keys()).public })
  }
  await add(first)
  save()
  store.allow({ id, devices: [first], local: { devices: [first], path: base } }, base)
  assert.deepEqual(store.groupCards()[0].allowed, [])
  room = await setGroupMode(room, 'off')
  assert.equal(save().mode, 'off')
  const input = { room: id, project, device: first, id: 'd'.repeat(32) }
  assert.throws(() => load().check(input))
  assert.throws(() => store.allow({ id, devices: [first] }))
  const paused = room
  room = await setGroupMode(room, 'read')
  const enabled = save()
  assert.ok(enabled.revision)
  assert.deepEqual(enabled.allowed, [first])
  assert.equal(enabled.local, undefined)
  assert.throws(() => store.save({ room: paused, activate: true }))
  await assert.rejects(setGroupMode(room, 'local'))
  const tools = {
    server: 'sample',
    revision: 'c'.repeat(64),
    tools: [{ name: 'lookup', stamp: 'b'.repeat(64) }],
  }
  store.setTools(id, enabled.revision, tools)
  assert.throws(() => store.setTools(id, enabled.revision))
  assert.throws(() => load().check({ ...input, agentRevision: enabled.revision }, true))
  await add(second)
  const card = save()
  assert.deepEqual(card.allowed, [first, second])
  assert.equal(JSON.stringify(welcome(room)).includes('lookup'), false)
  for (const device of [first, second]) {
    const q = { ...input, device, agentRevision: card.revision }
    const grant = load().check(q, true)
    assert.equal(grant.local, false)
    assert.deepEqual(grant.mcp, tools)
    assert.throws(() => load().check(q, true))
    assert.throws(() => load().check({ ...q, project: 'wrong' }))
    assert.throws(() => load().check({ ...q, device: self }))
    assert.throws(() => load().check({ ...q, device: 'DD001122' }))
  }
  room = await setGroupMode(room, 'off')
  const stopped = save()
  assert.throws(() => store.setTools(id, stopped.revision, tools))
  assert.throws(() => load().check({ ...input, agentRevision: card.revision }))
  store.setTools(id, stopped.revision)
  room = await setGroupMode(room, 'read')
  assert.equal(save().mcp, undefined)
  assert.throws(() => load().check({ ...input, agentRevision: card.revision }))
  assert.throws(() => store.setWorkspace(id, base, base, 'f'.repeat(64)))
})
test('个人群权限 · 仅本人本机可执行，不允许邀请、伪造类型或改造单人协作群', async (t) => {
  const base = realpathSync(mkdtempSync(resolve('test-output', 'private-room-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const self = 'FF001122',
    project = 'sample'
  const store = new Rooms(
    join(base, 'groups.dat'),
    () => ({ device: self }),
    writeFileSync,
    () => base
  )
  const room = await createRoom(project, self, '本人', 'personal')
  const peer = { device: 'AA000001', name: '访客', key: (await keys()).public }
  await assert.rejects(admit(room, peer))
  await assert.rejects(setGroupMode(await createRoom(project, self, '本人', 'team'), 'local'))
  const [card] = store.save({ room, activate: true })
  const q = { room: room.id, project, device: self, agentRevision: card.revision }
  assert.equal(store.check(q).local, true)
  assert.throws(() => store.check({ ...q, device: peer.device }))
  const read = await setGroupMode(room, 'read')
  assert.equal(
    await valid(read, { ...read.directory, policy: { ...read.directory.policy, kind: 'team' } }),
    false
  )
  const [next] = store.save({ room: read, activate: true })
  assert.throws(() => store.check(q))
  assert.equal(store.check({ ...q, agentRevision: next.revision }).local, false)
  assert.throws(() =>
    store.save({
      room: {
        ...read,
        directory: { ...read.directory, policy: { kind: 'team', mode: 'read', revision: 5 } },
      },
      activate: true,
    })
  )
})
