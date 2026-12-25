import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildSync } from 'esbuild'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron } from 'playwright-core'

const bundle = buildSync({
  stdin: {
    contents:
      "export { restoreNetwork } from './src/relay-settings'; export { defaults,configSchema } from './src/protocol'",
    resolveDir: process.cwd(),
  },
  write: false,
  format: 'esm',
  platform: 'node',
  bundle: true,
})
const { restoreNetwork, defaults, configSchema } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
)
const sealed = Buffer.from('test-blob').toString('base64')
const custom = { username: 'test-user', turn: 'turn:private.invalid:3478', relayOnly: true }
const locked = {
  isEncryptionAvailable: () => true,
  decryptString: () => {
    throw Error('拒绝访问')
  },
}
const available = { isEncryptionAvailable: () => true, decryptString: () => 'mock-secret' }
test('旧配置只有中继密文时不请求钥匙串，保留仅中继限制并要求补齐凭据', () => {
  let calls = 0
  const { net, warning } = restoreNetwork(
    { net: { username: '', relayOnly: true }, encrypted: sealed },
    {
      isEncryptionAvailable() {
        calls++
        return true
      },
      decryptString() {
        calls++
        return 'unused'
      },
    }
  )
  assert.equal(calls, 0)
  assert.deepEqual(net, { ...defaults, relayOnly: true })
  assert.ok(warning)
  assert(!configSchema.safeParse(net).success)
  assert(!configSchema.safeParse({ ...net, password: 'test' }).success)
  assert(!configSchema.safeParse({ ...net, username: 'only' }).success)
})
test('临时拒绝、系统不可用、空密码时保留账号密文和仅中继限制，重新授权后恢复', () => {
  for (const storage of [
    locked,
    { isEncryptionAvailable: () => false },
    { ...available, decryptString: () => '' },
  ]) {
    const result = restoreNetwork({ net: custom, encrypted: sealed }, storage)
    assert.equal(result.net.username, '')
    assert.equal(result.net.password, '')
    assert.equal(result.net.turn, custom.turn)
    assert(result.net.relayOnly)
    assert(result.warning)
    assert.equal(result.disk.username, custom.username)
    assert.equal(result.disk.password, '')
    assert.equal(result.encrypted, sealed)
    const restored = restoreNetwork({ net: result.disk, encrypted: result.encrypted }, available)
    assert.equal(restored.net.username, custom.username)
    assert.equal(restored.net.password, 'mock-secret')
    assert.equal(restored.disk.password, '')
  }
})
test('缺失凭据时仍保留原私有信令和中继地址，不附带其他服务的凭据', () => {
  const broker = 'wss://broker.invalid/mqtt'
  const { net, warning } = restoreNetwork(
    { net: { ...custom, broker, username: '' }, encrypted: sealed },
    available
  )
  assert.equal(net.broker, broker)
  assert.equal(net.turn, custom.turn)
  assert(net.relayOnly)
  assert(!net.username && !net.password && warning)
  assert.throws(() => restoreNetwork({ net: { broker: 'not-valid' } }, available), /连接地址/)
})

test(
  '真实桌面端 · 旧配置能启动，拒绝钥匙串后保存提醒不抹掉账号，重启可恢复',
  { timeout: 40000 },
  async (t) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'CoWork 启动-')))
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }))
    const settings = join(home, 'desk.json')
    const fixture = join(home, 'entry.cjs')
    writeFileSync(
      fixture,
      [
        "const {safeStorage}=require('electron')",
        'safeStorage.isEncryptionAvailable=()=>{global.queries=(global.queries||0)+1;return true}',
        "safeStorage.decryptString=()=>{if(process.env.RELAY_DENY==='1'){throw Error('测试拒绝')}return 'mock-secret'}",
        "if(!safeStorage.isEncryptionAvailable.toString().includes('queries')){throw Error('模拟存储未设置')}",
        'require(' + JSON.stringify(resolve('build/main.cjs')) + ')',
      ].join('\n')
    )
    const initial = {
      profile: { device: '1234ABCD' },
      mcpOptOut: true,
      automaticUpdates: false,
      encrypted: sealed,
    }
    const vault = 'e'.repeat(64)
    async function launch(deny, check) {
      const app = await _electron.launch({
        args: [fixture],
        env: {
          ...process.env,
          DESK_TEST_HOME: home,
          DESK_TEST_VAULT: vault,
          RELAY_DENY: deny ? '1' : '0',
        },
      })
      try {
        const page = await app.firstWindow()
        page.setDefaultTimeout(6500)
        await page.locator('#group-open').waitFor()
        const info = await page.evaluate(() => window.desk.settings())
        assert.equal(info.profile.device, initial.profile.device)
        await check(page, info, await app.evaluate(() => global.queries || 0))
      } finally {
        await app.close()
      }
    }
    writeFileSync(settings, JSON.stringify({ ...initial, net: { username: '' } }))
    await launch(false, async (page, info, calls) => {
      assert.equal(calls, 0)
      assert.equal(info.net.password, '')
      const runtime = await page.evaluate(() => window.desk.runtime())
      assert.equal(runtime.alerts, true)
      assert.equal(runtime.notifications, true)
    })
    writeFileSync(
      settings,
      JSON.stringify({ ...initial, net: custom, alerts: false, notifications: false })
    )
    await launch(true, async (page, info) => {
      assert(info.relayWarning)
      await page.getByRole('button', { name: '设置', exact: true }).click()
      await page.locator('#confirm').click()
      await page.locator('.modal').waitFor({ state: 'hidden' })
      const stored = JSON.parse(readFileSync(settings, 'utf8'))
      assert.equal(stored.net.username, custom.username)
      assert.equal(stored.encrypted, sealed)
      assert.equal(stored.automaticUpdates, false)
      assert.equal(stored.alerts, false)
      assert.equal(stored.notifications, false)
    })
    await launch(false, async (page, info) => {
      const runtime = await page.evaluate(() => window.desk.runtime())
      assert.equal(runtime.alerts, false)
      assert.equal(runtime.notifications, false)
      assert.equal(info.net.password, 'mock-secret')
      assert.equal(info.net.username, custom.username)
      assert(!readFileSync(settings, 'utf8').includes('mock-secret'))
    })
  }
)
