import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { _electron } from 'playwright-core'
import { checkDialogButton } from './dialog-controls.mjs'

async function port() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const value = server.address().port
  server.close()
  await once(server, 'close')
  return value
}
test(
  'A2A 桌面 · Agent 管理中分开控制两个调用方向、授权、查单、撤销和退出释放端口',
  { timeout: process.env.P2_FIXTURE ? 210000 : 110000 },
  async (t) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'agent-e2e-')))
    const root = join(home, '只读样例')
    mkdirSync(root)
    writeFileSync(
      join(home, 'desk.json'),
      JSON.stringify({ profile: { device: 'AE119823' }, mcpOptOut: true })
    )
    const env = {
      ...process.env,
      DESK_TEST_HOME: home,
      DESK_TEST_VAULT: randomBytes(32).toString('hex'),
    }
    let app
    t.after(async () => {
      await app?.close().catch(() => {})
      rmSync(home, { recursive: true, force: true, maxRetries: 3 })
    })
    app = await _electron.launch({ args: [resolve('.')], env, timeout: 18000 })
    const page = await app.firstWindow()
    page.setDefaultTimeout(7000)
    await page.locator('#group-open').waitFor()
    await app.evaluate(({ dialog, clipboard }, p) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] })
      clipboard.writeText = (text) => {
        globalThis.testCopy = text
      }
    }, root)
    const command = (action) => page.evaluate((a) => window.desk.incomingAgent(a), action)
    const blank = await command({ op: 'status' })
    assert.equal(blank.running, false)
    assert.equal(blank.root, undefined)
    assert.ok((await command({ op: 'choose', root })).error)
    const listen = await port()
    const url = 'http://127.0.0.1:' + listen
    const external = process.env.P2_FIXTURE
      ? await import(pathToFileURL(process.env.P2_FIXTURE))
      : null
    const tls = await external?.proxy(listen)
    if (tls) {
      t.after(() => tls.close())
    }
    const ui = page.getByRole('dialog', { name: '允许外部 Agent 调用 CoWork' })
    const click = (name) => ui.getByRole('button', { name, exact: true }).click()
    const menu = (name) => page.getByRole('button', { name, exact: true })
    await menu('设置').click()
    const settings = page.locator('.net-modal')
    await settings.getByText('登录时启动', { exact: true }).waitFor()
    assert.doesNotMatch(await settings.innerText(), /A2A|外部 Agent 调用/)
    await menu('关闭').click()
    const win = await app.browserWindow(page)
    await win.evaluate((window) => window.setContentSize(840, 630))
    await menu('Agent 管理').click()
    await menu('AI 工具').click()
    const services = page.getByRole('region', { name: 'A2A 服务' })
    const outbound = services.getByRole('switch', { name: '允许 CoWork 调用远程 Agent' })
    const manage = services.getByRole('button', { name: '管理外部 Agent 调用 CoWork' })
    await services.getByText('允许外部 Agent 调用 CoWork', { exact: true }).waitFor()
    assert.equal(await outbound.isChecked(), false)
    assert.ok(await services.evaluate((el) => el.scrollWidth <= el.clientWidth))
    if (process.env.P2_SCREENSHOTS) {
      await page.screenshot({ path: join(process.env.P2_SCREENSHOTS, 'agents.png'), scale: 'css' })
    }
    await manage.click()
    await ui.getByText('已关闭', { exact: true }).waitFor()
    assert.equal(await ui.getByRole('button', { name: '开启服务' }).isDisabled(), true)
    await click('选择目录')
    await ui.getByText(root, { exact: true }).waitFor()
    await ui.locator('input[type="number"]').fill(String(listen))
    if (tls) {
      await ui.locator('input[placeholder="留空仅供本机使用"]').fill(tls.origin)
    }
    await ui.locator('input[type="checkbox"]').check()
    await click('开启服务')
    await ui.getByText('运行中', { exact: true }).waitFor()
    await click('关闭服务设置')
    await services.getByText('运行中', { exact: true }).waitFor()
    assert.equal(await outbound.isChecked(), false)
    await outbound.click()
    await menu('开启调用').click()
    await services.getByRole('switch', { checked: true }).waitFor()
    assert.equal((await command({ op: 'status' })).running, true)
    if (process.env.P2_SCREENSHOTS) {
      await page.screenshot({ path: join(process.env.P2_SCREENSHOTS, 'running.png'), scale: 'css' })
    }
    await manage.click()
    await ui.getByText('运行中', { exact: true }).waitFor()
    await click('监听自检')
    await ui.getByText('本机监听和公开卡片检查通过。').waitFor()
    await ui.locator('summary').click()
    assert.ok((await ui.locator('pre').innerText()).includes('JSONRPC'))
    await ui.evaluate((dialog) => {
      dialog.scrollTop = dialog.scrollHeight
    })
    assert.ok(await ui.evaluate((dialog) => dialog.scrollTop > 0))
    await checkDialogButton(page, '关闭服务设置')
    const card = await (await fetch(url + '/.well-known/agent-card.json')).json()
    assert.equal(card.supportedInterfaces[0].url, (tls?.origin ?? url) + '/a2a')
    await ui.locator('summary').click()
    async function issue(name) {
      await ui.getByLabel('调用者名称').fill(name)
      await click('签发并复制令牌')
      await ui.locator('.agent-caller').filter({ hasText: name }).waitFor()
      const token = await app.evaluate(() => globalThis.testCopy)
      assert.equal(typeof token, 'string')
      assert.ok(!JSON.stringify(await command({ op: 'status' })).includes(token))
      assert.ok(!(await ui.innerText()).includes(token))
      return token
    }
    const a = await issue('独立客户端')
    const b = await issue('第二调用者')
    assert.ok(a !== b)
    await tls?.run(a, b)
    const post = (token, method, params) =>
      fetch(url + '/a2a', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'A2A-Version': '1.0',
          Authorization: 'Bearer ' + token,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
    const params = {
      message: { messageId: 'ui-sum', role: 'ROLE_USER', parts: [{ text: '请计算两个数的和。' }] },
    }
    const { result } = await (await post(a, 'SendMessage', params)).json()
    assert.equal(result.task.status.state, 'TASK_STATE_INPUT_REQUIRED')
    const id = result.task.id
    const other = await (await post(b, 'GetTask', { id })).json()
    assert.equal(other.error.code, -32001)
    await click('收到的 Agent 任务')
    await ui.locator('.agent-task').first().click()
    await ui.getByText(id, { exact: true }).waitFor()
    if (process.env.P2_SCREENSHOTS) {
      await ui.screenshot({ path: join(process.env.P2_SCREENSHOTS, 'task.png') })
    }
    await click('取消任务')
    await ui.locator('.agent-task').filter({ hasText: '已取消' }).first().waitFor()
    assert.equal(
      (await (await post(a, 'GetTask', { id })).json()).result.status.state,
      'TASK_STATE_CANCELED'
    )
    await click('服务与授权')
    if (process.env.P2_SCREENSHOTS) {
      await ui.screenshot({ path: join(process.env.P2_SCREENSHOTS, 'service.png') })
    }
    await ui.locator('.agent-caller').first().getByText('撤销').click()
    await click('确认撤销')
    await ui.getByText('已撤销凭据并停止该调用者的任务。').waitFor()
    assert.equal((await post(a, 'GetTask', { id })).status, 401)
    await click('停止服务')
    await ui.getByText('已关闭', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await ui.waitFor({ state: 'hidden' })
    await services.getByText('运行中', { exact: true }).waitFor({ state: 'hidden' })
    assert.equal(await outbound.isChecked(), true)
    await outbound.click()
    await menu('关闭调用').click()
    await services.getByRole('switch', { checked: false }).waitFor()
    assert.equal((await command({ op: 'status' })).running, false)
    await manage.click()
    await assert.rejects(fetch(url + '/.well-known/agent-card.json'))
    const second = join(home, 'another')
    mkdirSync(second)
    await app.evaluate(({ dialog }, p) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] })
      dialog.showMessageBox = async () => ({ response: 0 })
    }, second)
    await click('更换目录')
    await ui.getByText(second, { exact: true }).waitFor()
    assert.equal((await command({ op: 'status' })).callers.length, 0)
    await ui.locator('input[type="checkbox"]').check()
    await click('开启服务')
    await ui.getByText('运行中', { exact: true }).waitFor()
    assert.equal((await post(b, 'ListTasks', {})).status, 401)
    await click('关闭服务设置')
    await ui.waitFor({ state: 'hidden' })
    await services.getByText('运行中', { exact: true }).waitFor()
    await app.close()
    app = undefined
    await assert.rejects(fetch(url + '/.well-known/agent-card.json'))
  }
)
