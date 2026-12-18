import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { randomBytes, createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright-core'

test('群管理网页 · 在隔离实例验证登录、私信隔离、归档和撤销', { timeout: 35000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'td-web-'))
  const room = 'f'.repeat(32)
  const key = randomBytes(32).toString('hex')
  const digest = createHash('sha256').update(key).digest('hex')
  const owner = 'AC000001'
  const peer = 'BC000002'
  const py = '/opt/miniconda3/bin/python'
  const server = spawn(
    existsSync(py) ? py : 'python3',
    [
      '-B',
      '-u',
      '-c',
      `
import os
from server import Archive,Server
app=Server(Archive(os.environ['TEST_DB'],os.environ),'',0)
app.origin='http://127.0.0.1:'+str(app.server_port)
print(app.origin)
app.serve_forever()`,
    ],
    {
      cwd: resolve('../backend'),
      env: {
        ...process.env,
        TEST_DB: join(home, 'test.sqlite'),
        TANDEM_DIGEST: digest,
        TANDEM_ROOM: room,
        TANDEM_PROJECT: 'orders-demo',
        TANDEM_OWNER: owner,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    }
  )
  t.after(() => {
    server.kill()
    rmSync(home, { force: true, recursive: true })
  })
  const [url] = await once(createInterface({ input: server.stdout }), 'line')
  const base = url + '/tandem/'
  const call = async (action, data) => {
    const res = await fetch(base + 'api/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify(data),
    })
    assert.equal(res.status, 200)
    return res.json()
  }
  const members = [
    { device: owner, name: '开发' },
    { device: peer, name: '测试' },
  ].map((m) => ({ ...m, online: true, reachable: true }))
  await call('sync', {
    room,
    members,
    messages: [
      {
        id: 'e'.repeat(32),
        sender: owner,
        recipient: null,
        at: Date.now(),
        state: 'sent',
        body: '请核对支付流程 <b>纯文本</b>',
      },
      { id: 'a'.repeat(32), sender: peer, recipient: owner, at: Date.now(), state: 'confirmed' },
    ],
  })
  const { ticket } = await call('open', { room })
  const browser = await chromium.launch({
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
  })
  t.after(() => browser.close())
  const admin = await browser.newPage({ viewport: { width: 1100, height: 700 } })
  const guest = await browser.newPage({ viewport: { width: 380, height: 720 } })
  for (const page of [admin, guest]) {
    page.setDefaultTimeout(5500)
    page.on('pageerror', (e) => t.diagnostic(e.message))
  }
  await admin.goto(base + '#' + ticket)
  await admin.getByText('私信 · 回传已确认').waitFor()
  assert.equal(admin.url(), base)
  await admin.getByText('请核对支付流程 <b>纯文本</b>').waitFor()
  await admin.locator('#members').click()
  await admin.getByText('生成访问链接').click()
  await admin.locator('#invite[open]').waitFor()
  const link = await admin.locator('#link').inputValue()
  await admin.locator('#close').click()
  await guest.goto(link)
  await guest.locator('.body').waitFor()
  assert.equal(await guest.locator('#rows article').count(), 1)
  assert.equal(await guest.locator('#rows button').count(), 0)
  assert(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await admin.locator('#messages').click()
  await admin.locator('article').filter({ hasText: '请核对支付流程' }).getByText('归档').click()
  await admin.locator('#rows .body').waitFor({ state: 'hidden' })
  await guest.locator('#refresh').click()
  await guest.locator('.empty').waitFor()
  await admin.locator('#members').click()
  admin.on('dialog', (d) => d.accept())
  await admin.getByText('撤销网页访问', { exact: true }).click()
  await admin.getByText('网页访问已撤销').waitFor()
  await guest.locator('#refresh').click()
  await guest.locator('#login').waitFor()
})
