import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { _electron } from 'playwright-core'

test(
  '手机配对 · 侧栏和菜单可访问，执行权限需按设备和工作区核对，解绑需确认',
  { skip: process.platform !== 'darwin', timeout: 65000 },
  async (t) => {
    const home = mkdtempSync('/tmp/cowork-phone-')
    const dir = join(home, 'phone-service')
    mkdirSync(dir, { mode: 0o700 })
    const state = { projects: 51, pending: [], devices: [] }
    let invitations = 0
    const server = createServer((c) => {
      c.on('error', () => {})
      c.once('data', (d) => {
        const [action, value] = JSON.parse(d.toString())
        if (action === 'invite') {
          invitations++
          c.end(
            JSON.stringify({
              code: value ? '00123456' : '12345678',
              expires: Date.now() + 300000,
              label: 'BFFC15',
            })
          )
          return
        }
        if (action === 'list') {
          c.end(JSON.stringify(state) + '\n')
          return
        }
        assert.equal(action, 'review')
        if (value.action === 'remote') {
          const target = state.devices.find((row) => row.id === value.id)
          assert.equal(value.boundAt, target.boundAt)
          assert.deepEqual(value.previous, target.remote ?? [])
          target.remote = value.remote
        } else if (value.action === 'revoke') {
          assert.equal(value.id, state.devices[0].id)
          assert.equal(value.boundAt, state.devices[0].boundAt)
          state.devices = []
        } else {
          const pair = state.pending[0]
          assert.equal(value.id, pair.id)
          assert.equal(value.code, pair.code)
          assert.equal(value.expires, pair.expires)
          if (value.action === 'approve') {
            pair.approved = true
          } else {
            state.pending = []
          }
        }
        c.end('{"ok":true}\n')
      })
    })
    let app
    t.after(async () => {
      if (app) {
        await app.close().catch(() => {})
      }
      server.close()
      rmSync(home, { recursive: true, force: true })
    })
    app = await _electron.launch({
      args: [resolve('.')],
      env: {
        ...process.env,
        DESK_TEST_HOME: home,
        DESK_TEST_VAULT: randomBytes(32).toString('hex'),
      },
      timeout: 18000,
    })
    const page = await app.firstWindow()
    assert.ok(
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().every((w) => !w.isVisible() && !w.isFocusable())
      )
    )
    page.setDefaultTimeout(10000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    const modal = page.getByRole('dialog', { name: '手机配对' })
    const button = (name) => modal.getByRole('button', { name, exact: true })
    const shot = async (name) => {
      if (process.env.PHONE_SHOTS) {
        mkdirSync('test-output', { recursive: true })
        await page.screenshot({ path: 'test-output/phone-' + name + '.png' })
      }
    }
    await page.locator('#phone-pairing').click()
    await modal.getByText('这台电脑尚未配置手机访问').waitFor()
    server.listen(join(dir, 'admin.sock'))
    await once(server, 'listening')
    await button('重新检查').click()
    await button('复制手机端链接').waitFor()
    assert.ok(await modal.locator('img').evaluate((img) => img.naturalWidth > 0))
    await modal.getByText('1234 5678').waitFor()
    await button('换一个').click()
    await modal.getByText('0012 3456', { exact: true }).waitFor()
    await modal
      .locator('.ph-start')
      .getByText(/^\d:\d{2} 后过期$/)
      .waitFor()
    await shot('start')
    await page.keyboard.press('Escape')
    await modal.waitFor({ state: 'hidden' })
    const pair = {
      id: 'a'.repeat(64),
      account: '10000123',
      kind: 'Android',
      code: '03560789',
      expires: Date.now() + 300000,
      approved: false,
    }
    state.pending = [pair]
    await page.locator('#phone-pairing .ph-badge').waitFor()
    await app.evaluate(({ Menu }) =>
      Menu.getApplicationMenu()
        .items[0].submenu.items.find((item) => item.label === '手机配对…')
        .click()
    )
    await modal.getByText('0356 0789').waitFor()
    await modal.getByText(/核对两端的 8 位数字/).waitFor()
    await shot('request')
    await button('数字一致，允许配对').click()
    await button('撤回批准').waitFor()
    assert.equal(pair.approved, true)
    assert.equal(state.devices.length, 0)
    await shot('waiting')
    state.pending = []
    state.devices = [{ id: pair.id, account: pair.account, kind: pair.kind, boundAt: Date.now() }]
    await button('解除绑定').waitFor()
    await modal.getByText(/配对成功/).waitFor()
    await modal.getByText('1234 5678').waitFor()
    assert.equal(await modal.locator('details, summary').count(), 0)
    assert.equal(await button('绑定移动端').count(), 0)
    assert.equal(invitations, 3)
    await shot('paired')
    await page.keyboard.press('Escape')
    await modal.waitFor({ state: 'hidden' })
    await page.locator('#phone-pairing').click()
    await modal.getByText('绑定移动端 · Mac BFFC15').waitFor()
    await modal.getByText('1234 5678').waitFor()
    await button('管理执行权限').waitFor()
    assert.equal(invitations, 4)
    await shot('binding')
    state.pending = [{ ...pair, id: 'b'.repeat(64), code: '87654321', approved: false }]
    await modal.getByText('8765 4321').waitFor()
    assert.equal(await modal.locator('.ph-start').count(), 0)
    await button('拒绝').click()
    await modal.getByText('已取消本次配对。').waitFor()
    assert.equal(state.devices.length, 1)
    await button('复制手机端链接').waitFor()
    const editor = page.getByRole('dialog', { name: '管理执行权限' })
    const option = (name) => editor.getByRole('button', { name, exact: true })
    await button('管理执行权限').click()
    await editor.getByText(/暂时无法读取/).waitFor()
    assert.equal(await option('核对权限').isDisabled(), true)
    await page.keyboard.press('Escape')
    await modal.waitFor()
    const device = state.devices[0]
    const first = { fingerprint: 'f'.repeat(64), name: '工作台', directoryHint: 'sample/desktop' }
    const second = { fingerprint: 'e'.repeat(64), name: '工作台', directoryHint: 'sample/mobile' }
    const rows = Array.from({ length: 200 }, (_, i) => ({
      fingerprint: i.toString(16).padStart(64, '0'),
      name: '研发项目 ' + (i + 1),
      directoryHint: 'project/demo-' + (i + 1),
    }))
    state.workspaces = [first, second, ...rows]
    state.projects = state.workspaces.length
    assert(JSON.stringify(state).length > 16384)
    await modal.getByText(/202 个工作区/).waitFor()
    const grant = {
      action: 'remote',
      id: device.id,
      boundAt: device.boundAt,
      remote: [first.fingerprint],
      previous: [],
    }
    for (const invalid of [
      { ...grant, remote: ['/tmp/my-project'] },
      { ...grant, remote: [first.fingerprint, first.fingerprint] },
      { ...grant, previous: undefined },
      { ...grant, boundAt: undefined },
      { ...grant, grantAll: true },
    ]) {
      await assert.rejects(page.evaluate((input) => window.desk.phoneDecision(input), invalid))
    }
    await page.setViewportSize({ width: 840, height: 630 })
    await button('管理执行权限').click()
    const selected = editor.locator('input[type="checkbox"]:checked')
    assert.equal(await selected.count(), 0)
    const search = editor.getByRole('searchbox')
    await search.fill('DESKTOP')
    await editor.getByRole('checkbox', { name: /desktop/ }).check()
    await search.fill('工作台')
    await editor.getByRole('checkbox', { name: /mobile/ }).check()
    assert.equal(await selected.count(), 2)
    await shot('workspaces')
    assert(
      await editor.evaluate(
        (el) => el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1
      )
    )
    await option('核对权限').click()
    await editor.getByText(/运行命令/).waitFor()
    await editor.getByText(first.directoryHint).waitFor()
    await editor.getByText(second.directoryHint).waitFor()
    await shot('review')
    assert.equal(device.remote, undefined)
    await option('返回修改').click()
    assert.equal(await selected.count(), 2)
    await option('核对权限').click()
    await option('确认授权').click()
    await modal.getByText(/已更新执行权限/).waitFor()
    assert.deepEqual(device.remote, [first.fingerprint, second.fingerprint])
    await modal.getByText(/可执行与审批 · 2 个工作区/).waitFor()
    await shot('remote')
    await button('管理执行权限').click()
    await editor.getByRole('checkbox', { name: /mobile/ }).uncheck()
    await option('核对权限').click()
    await option('确认撤销').click()
    await modal.getByText(/可执行与审批 · 1 个工作区/).waitFor()
    assert.deepEqual(device.remote, [first.fingerprint])
    await button('管理执行权限').click()
    await editor.getByRole('checkbox', { name: /mobile/ }).check()
    await option('核对权限').click()
    // 复核期间同一浏览器重新绑定，不得把旧名单提交给新绑定。
    device.boundAt += 100
    device.remote = [second.fingerprint]
    await editor.getByText('绑定或执行权限已变化').waitFor()
    assert.equal(await option('确认授权').count(), 0)
    await option('返回设备列表').click()
    state.workspaces = undefined
    await button('管理执行权限').click()
    await editor.getByText(/暂时无法读取/).waitFor()
    await option('全部撤销').click()
    assert.deepEqual(device.remote, [second.fingerprint])
    await option('确认撤销').click()
    await modal.getByText(/已撤销这台手机的全部执行权限/).waitFor()
    assert.deepEqual(device.remote, [])
    assert.equal(state.devices.length, 1)
    await button('解除绑定').click()
    await button('取消').click()
    assert.equal(state.devices.length, 1)
    await button('解除绑定').click()
    await button('确认解除').click()
    await modal.getByText('已解除绑定。').waitFor()
    assert.equal(state.devices.length, 0)
    state.pending = [{ ...pair, approved: false }]
    await button('拒绝').click()
    await modal.getByText('已取消本次配对。').waitFor()
    assert.equal(state.pending.length, 0)
    await button('关闭手机配对').click()
    await page.locator('#group-open').waitFor()
    assert.deepEqual(errors, [])
  }
)
