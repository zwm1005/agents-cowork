// npm run pwa:test。真桌面窗口、移动浏览器和 Codex CLI，临时设备和目录，模拟身份及模型。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import {
  existsSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { createServer as socket } from 'node:net'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { chromium, webkit, _electron } from 'playwright-core'
import { tmpdir } from 'node:os'
import { dshModel } from './dsh-model.mjs'
import { binary, localModel, desktop } from './pwa-model.mjs'

async function setup(root) {
  const entry = join(root, 'fixture.cjs')
  const result = await build({
    stdin: {
      contents: [
        './src/codex-network',
        './src/pwa/codex-runner',
        './src/pwa/dsh-runner',
        './src/mobile/dsh-catalog',
        './src/pwa/link',
        './src/pwa/remote',
        './src/mobile/catalog',
      ]
        .map((path) => "export * from '" + path + "'")
        .join('\n'),
      resolveDir: process.cwd(),
    },
    platform: 'node',
    bundle: true,
    format: 'cjs',
    write: false,
  })
  writeFileSync(entry, result.outputFiles[0].contents)
  return import(entry)
}

function fixtureGateway(link, key) {
  const account = '10000077'
  const route = '1'.repeat(64)
  const types = {
    'app.js': 'text/javascript',
    'app.css': 'text/css',
    'index.html': 'text/html',
    'manifest.webmanifest': 'application/json',
    'icon-180.png': 'image/png',
  }
  return createServer(async (req, res) => {
    try {
      const path = req.url.slice('/cowork/'.length) || 'index.html'
      if (Object.hasOwn(types, path)) {
        res.setHeader('Content-Type', types[path])
        res.end(readFileSync('../.build/pwa/web/cowork/' + path))
      } else if (path === 'session' && req.method === 'GET') {
        res.end(JSON.stringify({ account, now: Date.now() }))
      } else if (path === 'session') {
        const chunks = []
        for await (const part of req) {
          chunks.push(part)
        }
        const selection = JSON.parse(Buffer.concat(chunks))
        if (selection.invite !== link.invite().code) {
          res.writeHead(410).end()
          return
        }
        res.end(JSON.stringify({ route, key: link.publicKey }))
      } else if (path === 'api') {
        const chunks = []
        for await (const part of req) {
          chunks.push(part)
        }
        const { wire, route: target } = JSON.parse(Buffer.concat(chunks))
        assert.equal(target, route)
        const body = Buffer.from(JSON.stringify({ account, execute: true, wire }))
        const tag = createHmac('sha256', Buffer.from(key, 'base64')).update(body).digest('hex')
        res.end(JSON.stringify(await link.receive(body, tag)))
      } else {
        res.writeHead(404).end()
      }
    } catch {
      res.writeHead(500).end()
    }
  })
}

async function openPhone(t, beforeResponse, withDsh = false, useSystemProxy = false) {
  assert.ok(existsSync(binary), '需要安装 Mac 版 Codex')
  const root = realpathSync(mkdtempSync('/tmp/pwa-'))
  const home = join(root, 'codex'),
    cwd = join(root, 'repo')
  mkdirSync(home)
  mkdirSync(cwd)
  mkdirSync(join(root, 'phone-service'))
  const cleanup = []
  t.after(async () => {
    try {
      for (const close of cleanup.reverse()) {
        await close()
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const { requests, cfg } = await localModel(t, home, cwd, beforeResponse)
  const { CodexProxy, connectCodex, Link, newKeys, RemoteTasks, runCodex, runDsh, DshCatalog } =
    await setup(root)
  let getNetwork
  if (useSystemProxy) {
    // 只能通过模拟系统代理命中回环模型，直连 .invalid 无法完成任务。
    const url = new URL(/base_url="([^"]+)"/.exec(cfg)[1])
    writeFileSync(join(home, 'config.toml'), cfg.replace(url.href, 'http://model.invalid/v1'))
    getNetwork = new CodexProxy(
      join(root, 'phone-service'),
      home,
      async () => 'PROXY ' + url.host,
      {}
    ).network
  }
  let dsh, mock
  if (withDsh) {
    const dshHome = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-sdk-')))
    cleanup.push(() => rmSync(dshHome, { recursive: true, force: true, maxRetries: 3 }))
    mock = await dshModel(dshHome, [
      { name: 'write', input: { file_path: 'approved.txt', content: 'approved' } },
      'DSH_FIRST_OK',
      { name: 'write', input: { file_path: 'denied.txt', content: 'denied' } },
      'DSH_SECOND_OK',
    ])
    cleanup.push(mock.close)
    mkdirSync(join(dshHome, 'storages'))
    writeFileSync(
      join(dshHome, 'storages/workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: { workspaceIds: ['test'], archivedSessionIds: [] },
        tables: { workspaces: { test: { path: cwd, title: '鲸鱼测试', sessionIds: [] } } },
      })
    )
    dsh = { binary: dshCLI, home: dshHome, catalog: new DshCatalog(dshHome), run: runDsh }
  }
  const rpc = await connectCodex(binary, home, getNetwork)
  cleanup.push(() => rpc.close())
  const catalog = rpc.catalog
  const call = catalog.call
  // 复现真机时序：手机 2 秒轮询，Codex 在约 3 秒后才把新 ID 写入当前账号的索引。
  let firstLookup = 0
  let delayedLookups = 0
  catalog.call = async (method, params) => {
    if (method === 'account/read') {
      return {
        account: { type: 'chatgpt' },
        userId: 'test',
        workspaceRouting: { chatgptAccountId: 'test' },
      }
    }
    if (
      method === 'thread/list' &&
      params.includedThreadIds &&
      !params.archived &&
      params.limit === 1
    ) {
      firstLookup ||= Date.now()
      if (Date.now() - firstLookup < 2800) {
        delayedLookups++
        return { data: [] }
      }
    }
    return call(method, params)
  }
  const { owner, projects } = await catalog.list()
  assert.equal(projects.length, 1)
  const scope = { owner, projects: projects.map((p) => p.fingerprint) }
  const state = { ...newKeys(), devices: [], scope }
  const tasks = new RemoteTasks(catalog, (input) => runCodex(input, getNetwork), binary, home, dsh)
  cleanup.push(() => tasks.close())
  const link = new Link(state, () => {}, catalog, tasks, dsh?.catalog)
  const gateway = fixtureGateway(link, state.gateway)
  const admin = socket((c) => {
    c.once('data', async (d) => {
      const [action, arg] = JSON.parse(d)
      c.end(
        JSON.stringify(
          action === 'invite'
            ? link.invite(arg)
            : action === 'review'
              ? await link.review(arg)
              : await link.management()
        ) + '\n'
      )
    })
  })
  cleanup.push(() => {
    gateway.closeAllConnections()
    gateway.close()
    admin.close()
  })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  admin.listen(join(root, 'phone-service/admin.sock'))
  await once(admin, 'listening')
  const desk = await _electron.launch({
    args: [resolve('.'), '--phone-pairing'],
    env: {
      ...process.env,
      DESK_TEST_HOME: root,
      DESK_TEST_VAULT: randomBytes(32).toString('hex'),
    },
  })
  cleanup.push(() => desk.close())
  const mac = await desk.firstWindow()
  mac.setDefaultTimeout(20000)
  const browser =
    process.env.COWORK_TEST_WEBKIT === '1'
      ? await webkit.launch()
      : await chromium.launch({ channel: 'chrome' })
  cleanup.push(() => browser.close())
  const page = await browser.newPage({
    viewport: { width: 393, height: 852 },
    isMobile: true,
    hasTouch: true,
    serviceWorkers: 'block',
  })
  page.setDefaultTimeout(15000)
  const button = (screen, name) => screen.getByRole('button', { name, exact: true })
  const tap = (name) => button(page, name).click()
  const click = (name) => button(mac, name).click()
  const first = page.locator('.row').first()
  const send = async (text) => {
    await page.getByLabel('发给 Codex').fill(text)
    await tap('发送')
    await button(page, '查看并审批').waitFor()
  }
  const rootURL = 'http://127.0.0.1:' + gateway.address().port + '/cowork/'
  const invite = link.invite()
  assert.match(invite.code, /^[0-9]{8}$/)
  assert.equal(await mac.locator('.ph-invite').innerText(), invite.code.match(/.{4}/g).join(' '))
  if (withDsh) {
    await page.goto(rootURL + '#pair=' + invite.code)
  } else {
    await page.goto(rootURL)
    await page.getByLabel('电脑邀请码').waitFor()
    assert.equal(link.admin('list').pending.length, 0)
    await page.getByLabel('电脑邀请码').fill(invite.code)
    await tap('核对目标电脑')
  }
  await page.getByText('配对电脑 · ' + invite.label).waitFor()
  assert.equal(page.url(), rootURL)
  await tap('发起配对')
  const code = await page.locator('.code').innerText()
  assert.match(code, /^\d{4} \d{4}$/)
  assert.equal(await mac.locator('.ph-code').innerText(), code)
  await click('数字一致，允许配对')
  await button(page, '确认绑定').waitFor()
  assert.equal(link.admin('list').devices.length, 0)
  await tap('确认绑定')
  await first.click()
  await tap('新建会话')
  await button(page, '刷新权限').waitFor()
  assert.equal(await page.getByLabel('发给 Codex').count(), 0)
  await click('管理执行权限')
  await mac.getByRole('checkbox', { name: /隔离测试/ }).check()
  await click('核对权限')
  await click('确认授权')
  await mac.getByRole('dialog', { name: '管理执行权限' }).waitFor({ state: 'hidden' })
  await tap('刷新权限')
  await tap('新建会话')
  return {
    page,
    mac,
    mock,
    click,
    first,
    button,
    tap,
    send,
    requests,
    cwd,
    home,
    projectId: projects[0].id,
    delayed: () => delayedLookups,
  }
}

test(
  '手机全流程 · 双向配对、按项目授权、仅有系统代理时执行、刷新续聊、拒绝与中止',
  { timeout: 95000 },
  async (t) => {
    const { page, first, button, tap, send, requests, cwd, delayed } = await openPhone(
      t,
      undefined,
      false,
      true
    )
    const editor = page.getByLabel('发给 Codex')
    await send('创建测试文件 granted.txt')
    await editor.fill('审批时也可以输入草稿')
    assert.ok(await button(page, '引导').isDisabled())
    assert.equal(await page.locator('.task-speaker [role=status]').textContent(), '等待审批')
    assert.equal(await page.locator('header [aria-label=停止任务]').count(), 1)
    await page.setViewportSize({width:320,height:430})
    await editor.focus()
    await page.waitForFunction(()=>{
      const h=document.querySelector('.conversation header')?.getBoundingClientRect()
      const list=document.querySelector('.conversation .scroll.chat')?.getBoundingClientRect()
      return h&&list&&h.bottom<=list.top+1&&h.top>=-1&&list.height>0&&h.right<=innerWidth+1
    },undefined,{timeout:3000})
    await page.setViewportSize({width:393,height:852})
    assert.ok(delayed() > 1)
    assert.equal(await page.getByText(/电脑已重新连接或授权已变更/).count(), 0)
    assert.equal(requests.length, 1)
    await tap('查看并审批')
    await page.getByText(/printf ok > granted.txt/).waitFor()
    await tap('仅允许此次')
    await page.getByText('第一轮样例已写入').first().waitFor()
    assert.equal(readFileSync(join(cwd, 'granted.txt'), 'utf8'), 'ok')
    await button(page, '发送').waitFor()
    assert.equal(await editor.inputValue(), '审批时也可以输入草稿')
    await page.reload()
    await first.click()
    await first.click()
    await page.getByText('第一轮样例已写入').first().waitFor()
    await page.locator('.speaker').filter({ hasText: 'Codex' }).first().waitFor()
    await page
      .locator('.action-row')
      .filter({ hasText: /已运行/ })
      .first()
      .waitFor()
    assert.equal(await page.locator('.speaker svg').count(), 1)
    assert.equal(await page.locator('.action-row').count(), 1)
    await send('第二轮，尝试写入 denied.txt')
    await tap('查看并审批')
    await tap('拒绝')
    await page.getByText('第二轮已取消本次命令').first().waitFor()
    if (process.env.PHONE_SHOTS) {
      mkdirSync('test-output', { recursive: true })
      await page.screenshot({ path: 'test-output/mobile-execution.png' })
    }
    assert.match(JSON.stringify(requests[2].input), /第一轮样例已写入/)
    assert.equal(existsSync(join(cwd, 'denied.txt')), false)
    await send('第三轮，在审批时停止')
    await editor.fill('中止也要保留这句话')
    await tap('停止任务')
    await page.getByText('任务已停止').first().waitFor()
    assert.equal(await editor.inputValue(), '中止也要保留这句话')
    assert.equal(existsSync(join(cwd, 'denied.txt')), false)
  }
)

test(
  '手机全流程 · 桌面持有空闲会话时保留原文，显式分支继承历史，原会话不重复执行',
  { timeout: 85000 },
  async (t) => {
    const { home, cwd, projectId, page, button, tap, send, requests } = await openPhone(t)
    const editor = page.getByLabel('发给 Codex')
    await send('第一条消息')
    await tap('查看并审批')
    await tap('拒绝')
    await page.getByText('第一轮样例已写入').first().waitFor()
    await button(page, '发送').waitFor()
    const { call, close } = await desktop(home, cwd)
    try {
      const { data } = await call('thread/list', { projectId, archived: false, limit: 10 })
      assert.equal(data.length, 1)
      const threadId = data[0].id
      const original = await call('thread/resume', { threadId, cwd, runtimeWorkspaceRoots: [cwd] })
      assert.equal(original.thread.status.type, 'idle')
      await editor.fill('手机继续检查同一个项目')
      await tap('发送')
      await button(page, '带上下文继续').waitFor()
      await page.getByText(/未找到可接入的 Codex 共享连接/).waitFor()
      assert.equal(requests.length, 2)
      assert.equal(await editor.inputValue(), '手机继续检查同一个项目')
      await editor.fill('留给原会话的下一条消息')
      await tap('带上下文继续')
      await button(page, '查看并审批').waitFor()
      await tap('查看并审批')
      await tap('拒绝')
      await page.getByText('第二轮已取消本次命令').first().waitFor()
      assert.equal(requests.length, 4)
      assert.match(JSON.stringify(requests[2].input), /第一条消息/)
      assert.equal(JSON.stringify(requests[2].input).split('手机继续检查同一个项目').length, 2)
      const updated = await call('thread/list', { projectId, archived: false, limit: 10 })
      assert.equal(updated.data.length, 2)
      const branch = updated.data.find((row) => row.id !== threadId)
      // 列表的摘要可能省略 forkedFromId，用会话详情核对来源。
      const details = await call('thread/read', { threadId: branch.id, includeTurns: false })
      assert.equal(details.thread.forkedFromId, threadId)
      assert.equal((await call('thread/turns/list', { threadId, limit: 5 })).data.length, 1)
      await tap('返回原会话')
      await page.getByText('第一轮样例已写入').first().waitFor()
      assert.equal(await editor.inputValue(), '留给原会话的下一条消息')
    } finally {
      await close()
    }
  }
)

test(
  '手机引导 · 生成时输入、同轮引导、返回会话、草稿保留和新会话隔离',
  { timeout: 85000 },
  async (t) => {
    const release = Promise.withResolvers()
    const { page, first, button, tap, requests } = await openPhone(t, (n) =>
      n === 1 ? release.promise : undefined
    )
    const editor = page.getByLabel('发给 Codex')
    const text = '先汇总当前进展，再给出建议'
    const follow = '补充一下：请把建议按优先级排列'
    const draft = '这句话还没写完，先不发'
    const original = await editor.elementHandle()
    try {
      await editor.fill(text)
      await tap('发送')
      await button(page, '停止任务').waitFor()
      await editor.fill(follow)
      await page.locator('button[aria-label="引导"]:enabled').waitFor()
      assert.ok(await original.evaluate((el) => el.isConnected && document.activeElement === el))
      assert.equal(await editor.inputValue(), follow)
      assert.equal(await page.locator('.task-speaker .task-icon.working').count(), 1)
      assert.equal(await page.locator('.task-speaker [role=status]').textContent(), '正在执行')
      assert.equal(await page.locator('.remote-composer [role=status], .remote-bar').count(), 0)
      assert.equal(requests.length, 1)
      if (process.env.PHONE_SHOTS) {
        mkdirSync('test-output', { recursive: true })
        await page.screenshot({ path: 'test-output/mobile-steer.png' })
      }
      await page.setViewportSize({ width: 320, height: 418 })
      await page.waitForFunction(() => {
        const input = document.querySelector('.remote-composer textarea')
        return (
          input &&
          input.getBoundingClientRect().bottom <= 418 &&
          input.clientHeight >= input.scrollHeight - 1 &&
          input.clientHeight > 40
        )
      })
      assert.equal(await editor.inputValue(), follow)
      await page.setViewportSize({ width: 393, height: 852 })
      await page.waitForFunction(
        () => document.querySelector('.remote-composer textarea')?.clientHeight < 45
      )
      await tap('引导')
      await page.locator('.question').filter({ hasText: follow }).waitFor()
      assert.equal(await editor.inputValue(), '')
      await editor.fill(draft)
      assert.equal(await page.locator('.task-speaker').count(), 1)
      assert.equal(await page.locator('.task-speaker [role=status]').textContent(), '正在执行')
      await tap('返回')
      await tap('新建会话')
      assert.equal(await editor.inputValue(), '')
      await editor.fill('其他新会话的草稿')
      assert.ok(await button(page, '发送').isDisabled())
      await page.locator('.remote-link').click()
      assert.equal(await editor.inputValue(), draft)
    } finally {
      release.resolve()
    }
    await page.getByText('任务已完成', { exact: true }).waitFor()
    assert.equal(await editor.inputValue(), draft)
    assert.equal(requests.length, 2)
    assert.equal(JSON.stringify(requests[1].input).split(follow).length, 2)
    assert.ok(!JSON.stringify(requests[1].input).includes(draft))
    await page.reload()
    await first.click()
    await first.click()
    await page.getByText('第一轮样例已写入').first().waitFor()
    assert.equal(await page.locator('.question').filter({ hasText: follow }).count(), 1)
    assert.equal(await page.locator('.question').filter({ hasText: text }).count(), 1)
  }
)

const dshCLI = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
test(
  'DeepSeek 手机全流程 · 既有配对、独立授权、新建、审批、刷新续聊与撤权',
  { timeout: 110000, skip: !existsSync(dshCLI) },
  async (t) => {
    const { page, mac, mock, click, tap, button, cwd, requests } = await openPhone(
      t,
      undefined,
      true
    )
    const editor = page.getByLabel('发给 DeepSeek Harness')
    const project = page.locator('.row').filter({ hasText: '鲸鱼测试' })
    const manage = async () => {
      await click('管理执行权限')
      await click('DeepSeek Harness')
      const dialog = mac.getByRole('dialog', { name: '管理执行权限' })
      await dialog.getByText('鲸鱼测试', { exact: true }).waitFor()
      return dialog
    }
    try {
      await page.reload()
      await page.locator('.row').first().waitFor()
      assert.equal(await project.count(), 0)
      const dialog = await manage()
      await dialog.locator('select').selectOption('run')
      if (process.env.PHONE_SHOTS) {
        await dialog.screenshot({ path: 'test-output/dsh-permissions.png' })
      }
      await click('核对权限')
      await click('确认授权')
      await dialog.waitFor({ state: 'hidden' })
      await page.reload()
      await tap('DeepSeek Harness')
      await project.click()
      await tap('新建会话')
      await editor.fill('请创建 approved.txt')
      await tap('发送')
      await button(page, '查看并审批').waitFor()
      await editor.fill('待发送的补充')
      await tap('查看并审批')
      await page.getByText(/新建或覆盖文件 approved.txt/).waitFor()
      if (process.env.PHONE_SHOTS) {
        await page.screenshot({ path: 'test-output/dsh-approval.png' })
      }
      await tap('仅允许此次')
      await page.getByText('DSH_FIRST_OK').first().waitFor()
      assert.equal(readFileSync(join(cwd, 'approved.txt'), 'utf8'), 'approved')
      await button(page, '发送').waitFor()
      assert.equal(await editor.inputValue(), '待发送的补充')
      await page.reload()
      await project.click()
      await page.locator('.row').first().click()
      await page.getByText('DSH_FIRST_OK').first().waitFor()
      await editor.fill('再写 denied.txt')
      await tap('发送')
      await tap('查看并审批')
      await tap('拒绝')
      await page.getByText('DSH_SECOND_OK').first().waitFor()
      assert.equal(existsSync(join(cwd, 'denied.txt')), false)
      assert.equal(requests.length, 0)
      assert.match(JSON.stringify(mock.requests[2].messages), /DSH_FIRST_OK/)
      await manage()
      await click('全部撤销')
      await click('确认撤销')
      await dialog.waitFor({ state: 'hidden' })
      await page.getByText('DSH_SECOND_OK').first().waitFor({ state: 'hidden', timeout: 22000 })
      await page.reload()
      await page.locator('.row').first().waitFor()
      assert.equal(await project.count(), 0)
    } catch (error) {
      console.error(
        '隔离测试页面',
        (await page.locator('body').innerText()).slice(-560),
        '模型请求数',
        mock.requests.length
      )
      throw error
    }
  }
)
