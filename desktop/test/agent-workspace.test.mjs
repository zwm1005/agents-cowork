import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { buildSync } from 'esbuild'

const tmp = mkdtempSync(join(tmpdir(), 'cowork-workspace-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
const bundle = join(tmp, 'workspace.cjs')
buildSync({
  entryPoints: ['src/agents/workspace-lock.ts'],
  outfile: bundle,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  bundle: true,
})
const { createWorkspaceLock, workspaceOverlaps } = createRequire(import.meta.url)(bundle)
const aliasType = process.platform === 'win32' ? 'junction' : 'dir'
function fixture() {
  const base = mkdtempSync(join(tmp, 'case-'))
  const parent = join(base, 'api')
  const child = join(parent, 'src')
  const other = join(base, 'api2')
  const alias = join(base, 'link')
  mkdirSync(child, { recursive: true })
  mkdirSync(other)
  symlinkSync(parent, alias, aliasType)
  const dir = join(base, 'private')
  const db = join(dir, 'agent-workspaces.sqlite')
  return { parent, child, other, alias, dir, db }
}

test('A02 真实根、父子、路径段与符号链接或联接', () => {
  const { parent, child, other, alias } = fixture()
  assert.equal(workspaceOverlaps(parent, parent), true)
  assert.equal(workspaceOverlaps(parent, child), true)
  assert.equal(workspaceOverlaps(child, parent), true)
  assert.equal(workspaceOverlaps(alias, child), true)
  assert.equal(workspaceOverlaps(join(alias, 'src'), child), true)
  assert.equal(workspaceOverlaps(parent, other), false)
  if (process.platform === 'win32') {
    assert.equal(workspaceOverlaps(parent.toUpperCase(), parent.toLowerCase()), true)
  }
  assert.throws(() => workspaceOverlaps('.', parent))
  assert.throws(() => workspaceOverlaps(join(parent, 'missing'), parent))
  assert.throws(() => workspaceOverlaps(bundle, parent))
})

test('A03 原子登记多个根，冲突时不占其他目录，释放后等待者才能开始', async () => {
  const { dir, parent, child, other, alias } = fixture()
  const lock = createWorkspaceLock(dir)
  const controller = new AbortController()
  const first = await lock.acquire(alias, controller.signal)
  assert.equal(first.path, realpathSync.native(parent))
  assert.equal(lock.tryAcquire([other, child]), undefined)
  const independent = lock.tryAcquire(other)
  assert.ok(independent)
  assert.equal(lock.holders().length, 2)
  const pending = lock.acquire([child, other], AbortSignal.timeout(3000))
  first.release()
  first.release()
  assert.equal(lock.holders().length, 1)
  independent.release()
  const next = await pending
  assert.equal(lock.tryAcquire(parent), undefined)
  assert.equal(lock.tryAcquire(other), undefined)
  assert.equal(next.paths.length, 2)
  next.release()
  assert.deepEqual(lock.holders(), [])
})

test('A03 排队中撤权或取消不遗留占用，开始后撤权不自动解锁', async () => {
  const { dir, parent, child } = fixture()
  const lock = createWorkspaceLock(dir)
  const running = new AbortController()
  const waiting = new AbortController()
  const first = await lock.acquire(child, running.signal)
  const pending = lock.acquire(parent, waiting.signal)
  waiting.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await assert.rejects(lock.acquire(child, waiting.signal), { name: 'AbortError' })
  running.abort()
  assert.equal(lock.tryAcquire(parent), undefined)
  first.release()
  assert.deepEqual(lock.holders(), [])
})

test('A03 等待中路径改指后要求重新授权，不遗留无主占用', async () => {
  const { dir, parent, other, alias } = fixture()
  const lock = createWorkspaceLock(dir)
  const first = lock.tryAcquire(parent)
  const pending = lock.acquire(alias, AbortSignal.timeout(3000))
  unlinkSync(alias)
  symlinkSync(other, alias, aliasType)
  first.release()
  await assert.rejects(pending, /工作区已变更/)
  assert.deepEqual(lock.holders(), [])
})

test('A03 持有期间根被改名后仍按目录身份和原路径保护', () => {
  const { dir, parent } = fixture()
  const lock = createWorkspaceLock(dir)
  const first = lock.tryAcquire(parent)
  const moved = parent + '-moved'
  renameSync(parent, moved)
  mkdirSync(parent)
  assert.equal(lock.tryAcquire(join(moved, 'src')), undefined)
  assert.equal(lock.tryAcquire(parent), undefined)
  first.release()
})

test('A04 未确认停止时保持隔离，旧心跳、迟到释放和重启都不能解锁', () => {
  const { dir, db, parent, child } = fixture()
  const lock = createWorkspaceLock(dir)
  const owner = { instanceId: 'codex-1', runId: 'run-1' }
  const first = lock.tryAcquire(parent, owner)
  const [row] = lock.holders()
  assert.equal(row.instanceId, owner.instanceId)
  assert.equal(row.runId, owner.runId)
  assert.equal(row.pid, process.pid)
  assert.equal(row.state, 'active')
  assert.equal(lock.confirmStopped(first.id), false)
  const connection = new DatabaseSync(db)
  connection.exec('UPDATE holders SET heartbeatAt=0')
  connection.close()
  assert.equal(lock.tryAcquire(child), undefined)
  first.quarantine()
  first.release()
  const restarted = createWorkspaceLock(dir)
  assert.equal(restarted.holders()[0].state, 'quarantined')
  assert.equal(restarted.tryAcquire(child), undefined)
  assert.equal(readFileSync(db).includes(Buffer.from(parent)), false)
  assert.equal(restarted.confirmStopped(first.id), true)
  const next = restarted.tryAcquire(child)
  assert.equal(restarted.confirmStopped(first.id), false)
  first.release()
  assert.equal(lock.tryAcquire(parent), undefined)
  next.release()
})

test('A04 不同进程同时抢占只允许一个，持有进程退出后先核实再解锁', async () => {
  const { dir, parent, child, alias, other } = fixture()
  const worker = async (path) => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      '-e',
      `const lock = require(process.argv[1]).createWorkspaceLock(process.argv[2])
      const lease = lock.tryAcquire(process.argv[3])
      console.log(lease?.id ?? 'busy')`,
      bundle,
      dir,
      path,
    ])
    return stdout.trim()
  }
  const ids = await Promise.all([parent, child, alias, join(alias, 'src')].map(worker))
  const won = ids.filter((id) => id !== 'busy')
  assert.equal(won.length, 1)
  const lock = createWorkspaceLock(dir)
  assert.equal(lock.tryAcquire(parent), undefined)
  const independent = lock.tryAcquire(other)
  assert.ok(independent)
  assert.equal(lock.confirmStopped(won[0]), true)
  const next = lock.tryAcquire(parent)
  assert.ok(next)
  next.release()
  independent.release()
})

test('A04 版本不兼容、数据库损坏、占用记录异常和写事务超时都停止可写执行', () => {
  const { dir, db, parent } = fixture()
  const lock = createWorkspaceLock(dir)
  lock.holders()
  const connection = new DatabaseSync(db)
  try {
    connection.exec('PRAGMA user_version=42')
    assert.throws(() => lock.tryAcquire(parent), /版本不兼容/)
    connection.exec('PRAGMA user_version=1; BEGIN IMMEDIATE')
    assert.throws(() => lock.tryAcquire(parent), /locked/)
    connection.exec('ROLLBACK')
    const lease = lock.tryAcquire(parent)
    connection.exec(`UPDATE holders SET scope='{"roots":[],"ancestors":[]}'`)
    assert.throws(() => lock.tryAcquire(parent), /占用记录异常/)
    lease.release()
  } finally {
    connection.close()
  }
  writeFileSync(db, 'invalid sqlite')
  assert.throws(() => lock.tryAcquire(parent))
  writeFileSync(db, '')
  assert.throws(() => createWorkspaceLock(dir).tryAcquire(parent))
})

test('A04 隔离时写库异常，迟到的 release 不能误删占用', () => {
  const { dir, db, parent } = fixture()
  const lock = createWorkspaceLock(dir)
  const lease = lock.tryAcquire(parent)
  const connection = new DatabaseSync(db)
  connection.exec('PRAGMA user_version=77')
  assert.throws(() => lease.quarantine())
  connection.exec('PRAGMA user_version=1')
  connection.close()
  lease.release()
  assert.equal(lock.tryAcquire(parent), undefined)
  lease.quarantine()
  assert.equal(lock.confirmStopped(lease.id), true)
  if (process.platform !== 'win32' && process.getuid() !== 0) {
    chmodSync(db, 0o400)
    assert.throws(() => lock.tryAcquire(parent))
  }
})
