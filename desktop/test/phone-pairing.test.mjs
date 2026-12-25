import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { _electron } from 'playwright-core'
import { checkDialogButton, dragRegion } from './dialog-controls.mjs'

test(
  '手机配对 · 侧栏和菜单可访问，执行权限需按设备和工作区核对，解绑需确认',
  { skip: process.platform !== 'darwin', timeout: 65000 },
  async (t) => {
    const home = mkdtempSync('/tmp/cowork-phone-')
    const dir = join(home, 'phone-service')
    mkdirSync(dir, { mode: 0o700 })
    const state = { projects: 51, pending: [], devices: [] }
    let invitations = 0
    let refreshes = 0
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
          if (value === true) {
            refreshes++
          }
          c.end(JSON.stringify(state) + '\n')
          return
        }
        assert.equal(action, 'review')
        if (value.action === 'share') {
          const target = state.devices[0]
          assert.equal(value.token, state.shareToken)
          assert.equal(value.pairing, target.pairing)
          assert.deepEqual(value.previous, state.defaultRead)
          assert.deepEqual(value.remote, target.remote)
          target.read = value.read
        } else if (value.action === 'posting') {
          const target = state.devices[0]
          assert.equal(value.pairing, target.pairing)
          assert.equal(value.boundAt, target.boundAt)
          assert.equal(value.previous, target.posting)
          target.posting = value.allow ? randomUUID() : undefined
        } else if (value.action === 'remote') {
          const target = state.devices.find((row) => row.id === value.id)
          assert.equal(value.boundAt, target.boundAt)
          assert.deepEqual(value.previous, target.remote ?? [])
          assert.equal(value.previousShared, undefined)
          assert.equal(value.shared, undefined)
          target.remote = value.remote
        } else if (value.action === 'dsh') {
          const target = state.devices.find((row) => row.id === value.id)
          assert.equal(value.boundAt, target.boundAt)
          assert.deepEqual(value.previous, target.dsh ?? { read: [], remote: [] })
          target.dsh = value.next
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
    await page.getByRole('button', { name: '手机与权限' }).click()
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
    assert.equal(await option('全选').isDisabled(), true)
    assert.equal(await option('核对权限').isDisabled(), true)
    await page.keyboard.press('Escape')
    await modal.waitFor()
    const device = state.devices[0]
    const post = modal.getByRole('checkbox', { name: /允许手机发群消息/ })
    assert.equal(await post.count(), 0)
    state.postingAvailable = true
    device.pairing = randomUUID()
    await post.waitFor()
    assert.equal(await post.isChecked(), false)
    await post.click()
    await modal.getByText(/已允许这台手机发群消息/).waitFor()
    assert.ok(device.posting)
    assert.equal(device.remote, undefined)
    await post.click()
    await modal.getByText(/已关闭群消息发送权限/).waitFor()
    assert.equal(device.posting, undefined)
    const first = { fingerprint: 'f'.repeat(64), name: '工作台', directoryHint: 'sample/desktop' }
    const second = { fingerprint: 'e'.repeat(64), name: '工作台', directoryHint: 'sample/mobile' }
    const rows = Array.from({ length: 200 }, (_, i) => ({
      fingerprint: i.toString(16).padStart(64, '0'),
      name: '研发项目 ' + (i + 1),
      directoryHint: 'project/demo-' + (i + 1),
    }))
    state.desktopReuse = 'detected'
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
      { ...grant, shared: [first.fingerprint] },
      { ...grant, previousShared: [], shared: [second.fingerprint] },
      { ...grant, previousShared: [first.fingerprint], shared: [] },
      { ...grant, previousShared: [], shared: [first.fingerprint, first.fingerprint] },
    ]) {
      await assert.rejects(page.evaluate((input) => window.desk.phoneDecision(input), invalid))
    }
    await page.setViewportSize({ width: 840, height: 630 })
    await button('管理执行权限').click()
    await checkDialogButton(page, '返回手机配对')
    await checkDialogButton(page, '关闭手机配对')
    await option('返回手机配对').click()
    await button('管理执行权限').click()
    const selected = editor.locator('input[type="checkbox"]:checked')
    assert.equal(await selected.count(), 0)
    const search = editor.getByRole('searchbox')
    await option('全选').click()
    assert.equal(await selected.count(), 202)
    const extra = { ...second, name: '新项目', fingerprint: 'd'.repeat(64) }
    state.workspaces.push(extra)
    await editor.getByRole('checkbox', { name: /新项目/ }).waitFor()
    assert.equal(await selected.count(), 202)
    await option('取消全选').click()
    await option('全选').click()
    state.workspaces.pop()
    await editor.getByText(/部分工作区已不可用/).waitFor()
    assert.equal(await option('核对权限').isDisabled(), true)
    await option('取消全选').click()
    assert.equal(await selected.count(), 0)
    await search.fill('研发项目')
    await option('全选搜索结果').click()
    assert.equal(await selected.count(), 200)
    await search.fill('demo-100')
    await option('取消选择搜索结果').click()
    await search.fill('')
    assert.equal(await selected.count(), 199)
    await option('取消全选').click()
    assert.equal(await option('核对权限').isDisabled(), true)
    assert.equal(device.remote, undefined)
    const normal = state.workspaces
    state.workspaces = Array.from({ length: 1025 }, (_, i) => ({
      fingerprint: i.toString(16).padStart(64, '0'),
      name: '范围测试 ' + i,
      directoryHint: 'sample/' + i,
    }))
    await editor.getByRole('checkbox', { name: /范围测试 1024/ }).waitFor()
    await option('全选').click()
    await editor.getByText(/最多授权 1024/).waitFor()
    assert.equal(await option('核对权限').isDisabled(), true)
    await option('取消全选').click()
    state.workspaces = normal
    await search.fill('DESKTOP')
    await editor.getByRole('checkbox', { name: /desktop/ }).check()
    await search.fill('工作台')
    await editor.getByRole('checkbox', { name: /mobile/ }).check()
    assert.equal(await selected.count(), 2)
    const share = editor.getByRole('checkbox', { name: '复用桌面会话' })
    assert.equal(await share.count(), 0)
    await editor.getByText(/自动尝试复用/).waitFor()
    await shot('workspaces')
    assert(
      await editor.evaluate(
        (el) => el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1
      )
    )
    await option('核对权限').click()
    await editor.getByText(/运行命令/).waitFor()
    await editor.getByText(/手机和电脑都能审批/).waitFor()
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
    // 旧的共享名单不再影响界面。当前服务没有可用连接时仅提示状态。
    state.desktopReuse = 'unavailable'
    device.shared = [second.fingerprint]
    await button('管理执行权限').click()
    await search.fill('mobile')
    await editor.getByText(/当前未检测到可接入/).waitFor()
    assert.equal(await share.count(), 0)
    assert.equal(await option('核对权限').isDisabled(), true)
    await editor.getByRole('checkbox', { name: /mobile/ }).uncheck()
    await option('核对权限').click()
    await editor.getByText(/恢复只读/).waitFor()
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
    state.dshStatus = 'ready'
    state.dshWorkspaces = [first, second, rows[0]]
    state.projects = 0
    await button('管理执行权限').click()
    await option('DeepSeek Harness').click()
    await option('全部设为仅查看').click()
    await editor.getByText('共享 3 个工作区 · 可执行 0 个').waitFor()
    await search.fill('工作台')
    await option('搜索结果设为可执行').click()
    await editor.getByText('共享 3 个工作区 · 可执行 2 个').waitFor()
    await shot('batch-dsh')
    assert.equal(await editor.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true)
    await search.fill('desktop')
    await option('搜索结果设为不共享').click()
    await editor.getByText('共享 2 个工作区 · 可执行 1 个').waitFor()
    await option('核对权限').click()
    assert.equal(device.dsh, undefined)
    await editor.getByText('不共享 → 可执行').waitFor()
    await editor.getByText('不共享 → 仅查看').waitFor()
    await option('确认授权').click()
    await modal.getByText(/已更新 DeepSeek Harness 权限/).waitFor()
    assert.deepEqual(device.dsh, {
      read: [second.fingerprint, rows[0].fingerprint],
      remote: [second.fingerprint],
    })
    assert.deepEqual(device.remote, [])
    assert.equal(state.devices.length, 1)
    state.defaultRead = [first.fingerprint]
    state.candidates = [first, second]
    state.shareToken = randomUUID()
    await button('刷新工作区共享范围').click()
    const sharing = page.getByRole('dialog', { name: '刷新工作区共享范围' })
    const newShare = sharing.getByRole('checkbox', { name: /mobile/ })
    await newShare.waitFor()
    assert.equal(refreshes, 1)
    assert.equal(await newShare.isChecked(), false)
    await newShare.check()
    await sharing.getByText('核对共享范围', { exact: true }).click()
    assert.equal(device.read, undefined)
    await sharing.getByText('确认共享', { exact: true }).click()
    await modal.getByText(/已更新这台手机的只读范围/).waitFor()
    assert.deepEqual(device.read, [first.fingerprint, second.fingerprint])
    assert.deepEqual(device.remote, [])
    assert.deepEqual(device.dsh.remote, [second.fingerprint])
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
    await modal.waitFor({ state: 'hidden' })
    assert.equal(await page.locator('main > header').evaluate(dragRegion), 'drag')
    await page.locator('#phone-pairing').waitFor()
    await page.getByRole('button', { name: '返回群聊' }).click()
    await page.locator('#group-open').waitFor()
    assert.deepEqual(errors, [])
  }
)
