// 在 desktop 下运行 node --test test/agent-rollback.mjs。仅使用本地 Git 基线和临时目录。
// 安装包演练另设 COWORK_OLD_ZIP 和 COWORK_NEW_ZIP，分别指向 macOS 0.24.0 与新版。
import { packageInstaller } from './agent-package-install.mjs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'
import { _electron } from 'playwright-core'

const { COWORK_OLD_ZIP, COWORK_NEW_ZIP } = process.env
const packaged = !!(COWORK_OLD_ZIP || COWORK_NEW_ZIP)
const baseline = 'b5341eaca02c860c0413c31fb120a1c49b6f9df7'
const self = 'AA119823'
const peer = 'AA000001'
const files = [
  'desktop/src',
  'desktop/assets',
  'desktop/scripts',
  'desktop/tsconfig.json',
  'desktop/package.json',
  'desktop/package-lock.json',
  'LICENSE',
  'backend/work-rules.json',
  'backend/web',
]

function prepare(dir, legacy) {
  mkdirSync(dir)
  if (legacy) {
    const archive = execFileSync('git', ['archive', baseline, '--', ...files], {
      cwd: process.env.COWORK_ROLLBACK_REPO || '..',
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
      maxBuffer: 16 * 1024 * 1024,
    })
    execFileSync('tar', ['-xf', '-', '-C', dir], { input: archive })
  } else {
    for (const file of files) {
      const destination = join(dir, file)
      mkdirSync(dirname(destination), { recursive: true })
      cpSync(resolve('..', file), destination, { recursive: true })
    }
  }
  const cwd = join(dir, 'desktop')
  symlinkSync(resolve('node_modules'), join(cwd, 'node_modules'), 'junction')
  execFileSync(process.execPath, ['scripts/build.mjs'], {
    cwd,
    env: { ...process.env, ACW_CLOUD: '', ACW_CLOUD_ORIGIN: '' },
  })
  return cwd
}

async function guestRoom(root) {
  const outfile = join(root, 'fixture.cjs')
  await build({
    entryPoints: ['src/durable.ts'],
    outfile,
    platform: 'node',
    format: 'cjs',
    bundle: true,
  })
  const { createRoom, admit, keys, welcome } = createRequire(import.meta.url)(outfile)
  const guest = await keys()
  const owner = await createRoom('orders-demo', peer, '群主')
  const signed = await admit(owner, { device: self, name: '本机', key: guest.public })
  return { ...welcome(signed), self, privateKey: guest.private }
}

async function loopbackPort() {
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const { port } = listener.address()
  listener.close()
  await once(listener, 'close')
  return port
}

const title =
  (packaged ? 'ZIP 安装包' : '桌面') + '回退 · 同一份群数据升级、迁移、退回 0.24.0 并重新升级'
const timeout = packaged ? 240000 : 90000
test(title, { timeout }, async (t) => {
  if (packaged) {
    assert.ok(COWORK_OLD_ZIP && COWORK_NEW_ZIP, '必须同时指定新旧两个 ZIP')
  }
  const root = realpathSync(
    mkdtempSync(join(packaged ? '/private/tmp' : tmpdir(), 'cowork-rollback-app-'))
  )
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const old = COWORK_OLD_ZIP || prepare(join(root, 'baseline'), true)
  const current = COWORK_NEW_ZIP || prepare(join(root, 'current'), false)
  const home = join(root, 'profile')
  const install = packaged ? packageInstaller(root, home) : undefined
  const sample = join(root, 'sample')
  mkdirSync(sample)
  mkdirSync(home, { mode: 0o700 })
  writeFileSync(
    join(home, 'desk.json'),
    JSON.stringify({
      profile: { device: self },
      mcpOptOut: true,
      alerts: false,
      automaticUpdates: false,
    })
  )
  const room = await guestRoom(root)
  const item = {
    id: 'b'.repeat(32),
    type: 'task',
    text: '离线回退演练',
    at: Date.now(),
    project: room.project,
    peer,
    mine: false,
    sample: true,
  }
  const env = {
    ...process.env,
    DESK_TEST_HOME: home,
    DESK_TEST_VAULT: randomBytes(32).toString('hex'),
    CODEX_HOME: join(home, 'test-codex'),
  }
  async function launch(cwd, run, enabled = '1') {
    const options = install?.(cwd, cwd === old) ?? { args: [cwd], cwd, env }
    const app = await _electron.launch({
      ...options,
      env: {
        ...options.env,
        COWORK_AGENT_BOARD: enabled,
        COWORK_AGENT_INBOUND: enabled,
        COWORK_AGENT_PROGRAMS: enabled,
        COWORK_AGENT_WRITES: enabled,
        COWORK_AGENT_PHONE: enabled,
      },
      timeout: 18000,
    })
    try {
      assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), home)
      if (packaged) {
        assert.equal(await app.evaluate(({ app }) => app.isPackaged), true)
        assert.equal(
          realpathSync(await app.evaluate(({ app }) => app.getPath('home'))),
          options.env.HOME
        )
      }
      const page = await app.firstWindow()
      page.setDefaultTimeout(7000)
      await page.context().setOffline(true)
      await page.locator('#group-open').waitFor()
      await app.evaluate(({ dialog }, path) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
        dialog.showMessageBox = async (_, options) => ({
          response: options.message.includes('切换到 Agent 管理') ? 1 : 0,
        })
      }, sample)
      const desk = (method, ...args) =>
        page.evaluate(([method, args]) => window.desk[method](...args), [method, args])
      const agents = async (command = { op: 'status' }) => {
        const result = await desk('agents', command)
        assert.equal(result.ok, true, result.error)
        return result.state
      }
      const incoming = (command = { op: 'status' }) => desk('incomingAgent', command)
      const [saved] = await desk('roomList')
      if (saved) {
        assert.equal(saved.id, room.id)
        assert.equal(saved.auto, false)
        await desk('roomSave', room, true)
        const rows = await desk('readHistory', room.id)
        assert.equal(rows.length, 1)
        assert.equal(rows[0].id, item.id)
        assert.equal(rows[0].text, item.text)
      }
      assert.equal(
        await page.evaluate(() => typeof window.desk.agents === 'function'),
        cwd === current
      )
      await run({ desk, agents, incoming, saved })
    } finally {
      await app.close()
    }
  }

  await launch(old, async ({ desk, saved }) => {
    assert.equal(saved, undefined)
    const [card] = await desk('roomSave', room, true)
    assert.equal(card.autoRead, true)
    assert.deepEqual(card.allowed, [peer])
    await desk('roomAuto', room.id, false)
    assert.equal(await desk('persist', room.id, [item]), true)
  })
  t.diagnostic('旧版创建测试群，保留一条历史，禁用自动入群')
  let migration
  await launch(current, async ({ agents, incoming, saved }) => {
    assert.equal(saved.autoRead, false)
    assert.deepEqual(saved.allowed, [])
    const state = await agents()
    migration = state.groups[0]
    assert.equal(migration.mode, 'off')
    assert.equal(migration.members, undefined)
    assert.deepEqual(state.rollout, { programs: true, writes: true, phone: true })
    assert.equal((await incoming({ op: 'choose' })).root, sample)
    const port = await loopbackPort()
    assert.equal((await incoming({ op: 'start', port, publicOrigin: '' })).running, true)
    const localPrograms = (s) =>
      s.agents
        .filter((a) => a.source === 'desktop')
        .map(({ agentRef, kind, enabled }) => ({ agentRef, kind, enabled }))
    const original = localPrograms(state)
    assert.deepEqual(original.map((a) => a.kind).sort(), ['codex', 'dsh'])
    for (const enabled of [true, false]) {
      const updated = await agents({ op: 'setOutbound', enabled })
      assert.equal(updated.outbound, enabled)
      assert.deepEqual(localPrograms(updated), original)
      assert.equal((await incoming()).running, true)
      const card = await fetch('http://127.0.0.1:' + port + '/.well-known/agent-card.json')
      assert.equal(card.status, 200)
      await card.json()
    }
    assert.equal((await incoming({ op: 'stop' })).running, false)
  })
  t.diagnostic('新版迁移群并撤权，出站开关不影响旧入站服务和本机助手配置')
  const database = join(home, 'agents.sqlite')
  const interrupted = '2d58fe6b-c94f-46d0-8642-6ac3005b7291'
  function journal(seed = false) {
    const db = new DatabaseSync(database, { readOnly: !seed })
    try {
      if (seed) {
        db.prepare(
          "INSERT INTO agent_runs_v1(origin, runId, owner, access, body, state, seq) VALUES ('test',?,'owner','access','body','running',2)"
        ).run(interrupted)
      }
      return db
        .prepare('SELECT runId,state,seq,errorCode FROM agent_runs_v1')
        .all()
        .map((r) => ({ ...r }))
    } finally {
      db.close()
    }
  }
  const before = journal(true)
  assert.deepEqual(before, [{ runId: interrupted, state: 'running', seq: 2, errorCode: null }])
  await launch(old, async ({ saved }) => {
    assert.equal(saved.autoRead, false)
    assert.deepEqual(saved.allowed, [])
    assert.equal(saved.local, undefined)
  })
  assert.deepEqual(journal(), before)
  t.diagnostic('旧版可读群和历史，旧授权为空，未触碰新任务记录')
  await launch(
    current,
    async ({ desk, agents, incoming, saved }) => {
      assert.deepEqual(saved.allowed, [])
      const state = await agents()
      assert.deepEqual(state.rollout, { programs: false, writes: false, phone: false })
      assert.equal(state.outbound, false)
      assert.equal((await incoming()).running, false)
      assert.deepEqual(state.groups[0], migration)
      await assert.rejects(desk('roomAllow', room.id, []))
      const denied = await desk('agents', {
        op: 'groupGrant',
        groupId: room.id,
        principal: peer,
        revision: 0,
        mode: 'local',
        agentRef: state.agents[0].agentRef,
      })
      assert.equal(denied.ok, false)
      assert.deepEqual((await agents()).groups[0], migration)
    },
    '0'
  )
  assert.deepEqual(journal(), [
    { runId: interrupted, state: 'unknown', seq: 3, errorCode: 'INTERRUPTED' },
  ])
  t.diagnostic('中断任务只标为未知，无新增任务')
  t.diagnostic('重新升级后保留暂停和关闭设置，旧授权入口被阻止')
})
