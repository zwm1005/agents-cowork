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
  'Agent 管理 · 桌面实例独立保存、取消、恢复自动、旧配置及凭据保护',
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
    const dshFile = join(home, 'phone-service', 'dsh-proxy.json')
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
    const click = (name) => page.getByRole('button', { name, exact: true }).click()
    await click('设置')
    await modal.getByText('登录时启动').waitFor()
    assert.equal(await modal.locator('.agent-proxies, .agent-manager-entry').count(), 0)
    await click('取消')
    await click('Agent 管理')
    await click('AI 工具')
    const sheet = page.locator('.am-sheet')
    const chip = (name) => page.locator('.am-proxy-chip[aria-label^="' + name + ' 的"]')
    const field = sheet.getByLabel('代理地址', { exact: true })
    const mode = (name) => sheet.getByText(name, { exact: true }).click()
    const close = async (save = true) => {
      await click(save ? '保存代理' : '取消')
      await sheet.waitFor({ state: 'hidden' })
    }
    const saved = () => JSON.parse(readFileSync(file, 'utf8'))
    const savedDsh = () => JSON.parse(readFileSync(dshFile, 'utf8'))
    const call = (command) => page.evaluate((cmd) => window.desk.agents(cmd), command)
    const status = async () => (await call({ op: 'status' })).state.agents
    const inspect = (agent = 'codex') =>
      page.evaluate((name) => window.desk.agentProxy(name, true), agent)
    await chip('Codex').waitFor()
    assert.match(await chip('Codex').innerText(), /自动检测/)
    assert.match(await chip('DeepSeek Harness').innerText(), /直连/)
    assert.deepEqual(await inspect(), {
      enabled: true,
      address: 'http://127.0.0.1:8787',
      source: 'system',
    })
    assert.equal((await inspect('dsh')).address, 'http://127.0.0.1:8787')
    await assert.rejects(inspect('other'))
    const [original, dsh] = await status()
    const command = { op: 'setProxy', agentRef: original.agentRef, revision: original.revision }
    assert.equal(
      (
        await call({
          ...command,
          proxy: { mode: 'manual', address: 'http://user:pass@invalid:7897' },
        })
      ).ok,
      false
    )
    assert.equal(
      (await call({ ...command, proxy: { mode: 'off' }, other: dsh.agentRef })).ok,
      false
    )
    await chip('Codex').click()
    await mode('手动代理')
    await field.fill('9999')
    await close(false)
    assert.equal(existsSync(file), false)
    assert.equal(existsSync(dshFile), false)
    await chip('Codex').click()
    await mode('手动代理')
    await field.fill('http://user:pwd@proxy.invalid:9090')
    await sheet.getByRole('alert').waitFor()
    assert.ok(await sheet.getByRole('button', { name: '保存代理' }).isDisabled())
    await field.fill('9080')
    await close()
    assert.deepEqual(saved(), { mode: 'manual', address: 'http://127.0.0.1:9080' })
    assert.equal(existsSync(dshFile), false)
    assert.equal((await call({ ...command, proxy: { mode: 'off' } })).ok, false)
    assert.equal((await status())[1].revision, dsh.revision)
    await chip('DeepSeek Harness').click()
    await mode('手动代理')
    await field.fill('7897')
    await close()
    assert.deepEqual(savedDsh(), { mode: 'manual', address: 'http://127.0.0.1:7897' })
    await page.reload()
    await click('Agent 管理')
    await click('AI 工具')
    await chip('Codex').getByText('http://127.0.0.1:9080').waitFor()
    await chip('DeepSeek Harness').getByText('http://127.0.0.1:7897').waitFor()
    await chip('Codex').click()
    await mode('直连')
    await close()
    assert.equal(saved().mode, 'off')
    writeFileSync(join(codex, '.env'), 'HTTPS_PROXY=http://user:secret@proxy.invalid:9123\n')
    await chip('Codex').click()
    await mode('自动检测')
    assert.deepEqual(await inspect(), {
      enabled: true,
      address: 'http://proxy.invalid:9123',
      source: 'codex',
    })
    assert.doesNotMatch(await sheet.innerText(), /secret/)
    await close()
    assert.deepEqual(saved(), { mode: 'auto' })
    assert.doesNotMatch(JSON.stringify(await status()), /secret/)
    assert.deepEqual(savedDsh(), { mode: 'manual', address: 'http://127.0.0.1:7897' })
    rmSync(join(codex, '.env'))
    await route('DIRECT')
    assert.equal((await inspect()).enabled, false)
    await route('SOCKS5 localhost:1080')
    assert.equal((await inspect()).address, 'socks5h://localhost:1080')
    writeFileSync(file, '{')
    await page.reload()
    await click('Agent 管理')
    await click('AI 工具')
    await chip('Codex').getByText('待确认').waitFor()
    await chip('Codex').click()
    await mode('自动检测')
    await close()
    assert.deepEqual(saved(), { mode: 'auto' })
    assert.deepEqual(savedDsh(), { mode: 'manual', address: 'http://127.0.0.1:7897' })
  }
)
