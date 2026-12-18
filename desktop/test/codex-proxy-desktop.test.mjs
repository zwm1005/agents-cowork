import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { _electron } from 'playwright-core'

test(
  '桌面设置 · 系统代理预填、保存和取消、手动关闭、恢复自动及 Codex 凭据保护',
  { timeout: 45000 },
  async (t) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'codex-proxy-ui-')))
    const codex = join(home, 'test-codex')
    mkdirSync(codex)
    writeFileSync(
      join(home, 'desk.json'),
      JSON.stringify({ profile: { device: 'AE119823' }, mcpOptOut: true })
    )
    const file = join(home, 'phone-service', 'codex-proxy.json')
    const env = {
      ...process.env,
      DESK_TEST_HOME: home,
      DESK_TEST_VAULT: randomBytes(32).toString('hex'),
    }
    for (const key of Object.keys(env)) {
      if (/^(http|https|all|no)_proxy$/i.test(key)) {
        delete env[key]
      }
    }
    let app
    t.after(async () => {
      await app?.close().catch(() => {})
      rmSync(home, { recursive: true, force: true, maxRetries: 3 })
    })
    app = await _electron.launch({ args: [resolve('.')], env, timeout: 18000 })
    const page = await app.firstWindow()
    page.setDefaultTimeout(6000)
    await page.locator('#group-open').waitFor()
    const route = (value) =>
      app.evaluate(({ session }, value) => {
        session.defaultSession.resolveProxy = async () => value
      }, value)
    await route('PROXY 127.0.0.1:8787; DIRECT')
    const modal = page.locator('.net-modal')
    const field = modal.locator('#codex-proxy-address')
    const toggle = modal.getByRole('checkbox', { name: 'Codex 代理', exact: true })
    const open = async () => {
      await page.locator('.sidefoot .settings').filter({ hasText: '设置' }).click()
      await field.waitFor()
    }
    const close = async (save = true) => {
      await modal.locator(save ? '#confirm' : '.actions button:first-child').click()
      await modal.waitFor({ state: 'hidden' })
    }
    const saved = () => JSON.parse(readFileSync(file, 'utf8'))
    await open()
    assert.equal(await toggle.isChecked(), true)
    assert.equal(await field.inputValue(), 'http://127.0.0.1:8787')
    await modal.getByText('自动 · 系统代理').waitFor()
    await close()
    assert.equal(existsSync(file), false)
    await open()
    await field.fill('9999')
    await close(false)
    assert.equal(existsSync(file), false)
    await open()
    assert.equal(await field.inputValue(), 'http://127.0.0.1:8787')
    await field.fill('http://user:pwd@proxy.invalid:9090')
    await modal.locator('#confirm').click()
    await modal.getByText('请输入有效端口', { exact: false }).waitFor()
    assert.equal(existsSync(file), false)
    await field.fill('9080')
    await close()
    assert.deepEqual(saved(), { mode: 'manual', address: 'http://127.0.0.1:9080' })
    await open()
    await toggle.uncheck()
    await close()
    assert.deepEqual(saved(), { mode: 'off', address: 'http://127.0.0.1:9080' })
    writeFileSync(join(codex, '.env'), 'HTTPS_PROXY=http://user:secret@proxy.invalid:9123\n')
    await open()
    assert.equal(await toggle.isChecked(), false)
    assert.equal(await field.isDisabled(), true)
    await modal.getByText('重新自动检测').click()
    await modal.getByText('自动 · Codex 配置').waitFor()
    assert.equal(await field.inputValue(), 'http://proxy.invalid:9123')
    assert.equal(await toggle.isChecked(), true)
    await close()
    assert.deepEqual(saved(), { mode: 'auto' })
    assert.equal(
      JSON.stringify(await page.evaluate(() => window.desk.codexProxy())).includes('secret'),
      false
    )
    await open()
    await toggle.uncheck()
    await close()
    assert.deepEqual(saved(), { mode: 'off' })
    await open()
    assert.equal(await toggle.isChecked(), false)
    await toggle.check()
    await close()
    assert.deepEqual(saved(), { mode: 'auto' })
    rmSync(join(codex, '.env'))
    await route('DIRECT')
    await open()
    assert.equal(await toggle.isChecked(), false)
    await route('SOCKS5 localhost:1080')
    await modal.getByText('重新自动检测').click()
    await modal.getByText('自动 · 系统代理').waitFor()
    assert.equal(await field.inputValue(), 'socks5h://localhost:1080')
    await route('DIRECT')
    await modal.getByText('重新自动检测').click()
    await modal.getByText('未检测到可用代理').waitFor()
    assert.equal(await field.inputValue(), '')
    await close()
  }
)
