import { localRelay } from './local-relay.mjs'
import { checkButton, checkDialogButton, dragRegion } from './dialog-controls.mjs'
import { escaped } from './request-sample.mjs'
import { test } from 'node:test'
import { randomBytes } from 'node:crypto'
const vaultKey = randomBytes(32).toString('hex')
import { writeFileSync, readdirSync, statSync, symlinkSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { setTimeout as pause } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { _electron } from 'playwright-core'
import mp from 'mqtt-packet'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, realpathSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import { parse, stringify } from 'smol-toml'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
mkdirSync('test-output', { recursive: true })
async function launch(t, side, original = '', optOut = false, workURL = '') {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'Tandem ' + side + '-')))
  if (original) {
    mkdirSync(join(home, 'test-codex'))
    writeFileSync(join(home, 'test-codex/config.toml'), original)
  }
  if (optOut) {
    writeFileSync(
      join(home, 'desk.json'),
      JSON.stringify({ profile: { device: 'AE119823' }, mcpOptOut: true })
    )
  }
  const fixture = join(home, 'work-entry.cjs')
  if (workURL) {
    // 只在本测试的临时主进程里转接群任务请求，不在发行代码提供入口覆盖。
    assert.match(workURL, /^http:\/\/127\.0\.0\.1:\d+$/)
    writeFileSync(
      fixture,
      `
      const send=globalThis.fetch
      globalThis.fetch=(url,init)=>send(typeof url==='string' && url.startsWith('https://tasks.invalid/tandem/api/') ?
        ${JSON.stringify(workURL)}+new URL(url).pathname : url,init)
      require(${JSON.stringify(resolve('build/main.cjs'))})`
    )
  }
  const reopen = side === 'repeatedStartup'
  if (reopen) {
    // 在应用自己的 ready 处理器之前模拟重复启动，不依赖真实钥匙串或机器速度。
    writeFileSync(
      fixture,
      `
      const {app,BrowserWindow}=require('electron')
      app.whenReady().then(()=>{
        app.emit('second-instance',{},['app'],process.cwd(),{})
        app.emit('second-instance',{},['app'],process.cwd(),{})
        global.windowsBeforeSetup=BrowserWindow.getAllWindows().length
      })
      require(${JSON.stringify(resolve('build/main.cjs'))})`
    )
  }
  const app = await _electron.launch({
    args: [workURL || reopen ? fixture : resolve('.')],
    env: {
      ...process.env,
      DESK_TEST_HOME: home,
      DESK_TEST_VAULT: vaultKey,
      ...(side === 'pausedPersonal' ? { COWORK_AGENT_WRITES: '0' } : {}),
      ...(side === 'trayTest' ? { DESK_TEST_TRAY: '1' } : {}),
    },
    timeout: 18000,
  })
  const page = await app.firstWindow()
  const apps = [{ app, page }]
  t.after(async () => {
    for (const instance of apps) {
      if (!instance.page.isClosed()) {
        await instance.app.close().catch(() => {})
      }
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  })
  page.setDefaultTimeout(10000)
  page.on('pageerror', (e) => t.diagnostic(e.message.slice(0, 170)))
  page.on('console', (m) => {
    if (m.type() === 'error') {
      t.diagnostic(m.text().slice(0, 130))
    }
  })
  await page.locator('#group-open').waitFor()
  if (process.platform === 'darwin') {
    const quiet = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().every(
        (w) => !w.isVisible() && !w.isFocused() && !w.isFocusable()
      )
    )
    assert.ok(quiet, '隔离客户端必须在后台运行，不能显示窗口或抢占焦点')
  }
  await page.evaluate(() => {
    window.rtcDebug = []
    const record = (...x) => window.rtcDebug.push(x)
    const watch = (dc) => {
      record('dc', dc.readyState)
      dc.addEventListener('open', () => record('open'))
      dc.addEventListener('message', (e) => record('receive', JSON.parse(e.data).type))
      const send = dc.send.bind(dc)
      dc.send = (data) => {
        record('send', JSON.parse(data).type)
        return send(data)
      }
      return dc
    }
    const source = window.RTCPeerConnection
    window.RTCPeerConnection = class extends source {
      constructor(cfg) {
        super(cfg)
        window.debugPC = this
        this.addEventListener('datachannel', (e) => watch(e.channel))
        this.addEventListener('icecandidate', (e) =>
          record(
            'candidate',
            e.candidate?.type,
            e.candidate?.protocol,
            e.candidate?.address?.endsWith('.local')
          )
        )
        this.addEventListener('icecandidateerror', (e) =>
          record('iceError', e.errorCode, e.errorText)
        )
        this.addEventListener('iceconnectionstatechange', () =>
          record('ice', this.iceConnectionState)
        )
        this.addEventListener('connectionstatechange', () => record('pc', this.connectionState))
        this.addEventListener('signalingstatechange', () => record('signal', this.signalingState))
      }
      createDataChannel(...args) {
        return watch(super.createDataChannel(...args))
      }
      async addIceCandidate(v) {
        record('remote', v.candidate.split(' typ ')[1]?.split(' ')[0])
        return super.addIceCandidate(v)
      }
    }
  })
  return { app, page, home, apps, original }
}
async function openPanel(page, tab = 'members') {
  const trigger = page.locator('#' + tab + '-toggle')
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') {
    await trigger.click()
  }
  await page.locator(tab === 'members' ? '.memberlist' : '.group-options').waitFor()
}
async function enterByName(page, name, code = '', fromSidebar = false) {
  if (fromSidebar) {
    await page.locator('.section button').click()
    await page.locator('.group-menu').getByText('加入群聊').click()
  } else {
    await page.locator(code ? '#group-join' : '#group-open').click()
  }
  if (code) {
    assert.equal(await page.locator('#group-alias').count(), 0)
    await page.locator('#group-pin').fill(code)
    await page.locator('#confirm').click()
    await page.getByText('群码验证通过').waitFor()
  }
  await page.locator('#group-alias').fill(name)
  await page.locator('#confirm').click()
}
async function inviteCode(page) {
  await openPanel(page)
  await page.locator('#invite-member').click()
  return page.locator('#group-code code').innerText()
}
async function groupMode(page, mode) {
  await openPanel(page, 'settings')
  const field = page.locator('#room-mode')
  if (await field.isEnabled()) {
    await field.selectOption(mode)
  }
  await page.waitForFunction(
    async (mode) => (await window.desk.roomList()).find((c) => c.selected)?.mode === mode,
    mode
  )
  await openPanel(page)
}
async function disableAuto(page) {
  await groupMode(page, 'off')
}
async function connectDispatch(t, { home, page, original }) {
  const root = join(home, 'test-codex')
  const cfg = join(root, 'config.toml')
  assert(existsSync(join(home, 'dispatch.json')))
  assert.equal((await page.evaluate(() => window.desk.dispatchInfo())).mode, 'on')
  assert.equal(await page.getByRole('button', { name: 'Codex 协作', exact: true }).count(), 0)
  const updated = readFileSync(cfg, 'utf8')
  assert(updated.startsWith(original))
  const files = readdirSync(root).filter((p) => p.endsWith('.bak'))
  assert.equal(files.length, original ? 1 : 0)
  if (original) {
    assert.equal(readFileSync(join(root, files[0]), 'utf8'), original)
  }
  const server = parse(updated).mcp_servers.cowork
  assert.equal(server.tools.cowork_assign.approval_mode, 'prompt')
  assert.equal(server.tools.cowork_accept.approval_mode, 'prompt')
  assert.equal(server.tools.cowork_classify.approval_mode, 'approve')
  assert.equal(server.tools.cowork_progress.approval_mode, 'approve')
  assert.equal(server.tools.cowork_complete.approval_mode, 'approve')
  assert.equal((await page.evaluate(() => window.desk.setDispatch(true))).mode, 'on')
  assert.equal(readFileSync(cfg, 'utf8'), updated)
  const client = new Client({ name: 'test-dispatch', version: '0.8' })
  await client.connect(
    new StdioClientTransport({ command: server.command, args: server.args, env: server.env })
  )
  t.after(() => client.close())
  assert(client.getInstructions().includes('cowork_classify'))
  const tools = (await client.listTools()).tools
  const agents=await client.callTool({name:'cowork_agents',arguments:{}})
  assert.equal(!!agents.isError,false)
  assert.ok(Array.isArray(JSON.parse(agents.content[0].text).groups))
  assert.equal(tools.find((t) => t.name === 'cowork_classify').annotations.openWorldHint, false)
  assert.deepEqual(tools.map((x) => x.name).sort(), [...server.enabled_tools].sort())
  assert.equal(tools.find((x) => x.name === 'cowork_assign').annotations.readOnlyHint, false)
  const call = async (name, args = {}, fail = false) => {
    const result = await client.callTool({ name, arguments: args })
    assert.equal(!!result.isError, fail, JSON.stringify(result.content).slice(0, 250))
    if (!fail) {
      return JSON.parse(result.content[0].text)
    }
  }
  return { call, cfg, original, server, client }
}
async function classify(call, id, intent = 'task', previous) {
  const box = await call('tandem_inbox', { id })
  const row = [...box.messages, ...box.tasks].find((m) => m.id === id)
  assert(row)
  const args = {
    project: box.project,
    device: row.device ?? box.device,
    session: row.session ?? box.session,
    id,
    intent,
    previous,
  }
  const data = await call('tandem_classify', args)
  assert.equal(data.intent, intent)
  return args
}
async function createPair(t, title, mockConfig = '', workURL = '') {
  const a = await launch(t, 'owner', mockConfig, false, workURL)
  const b = await launch(t, 'member', mockConfig, false, workURL)
  if (process.env.LIVE_EMQX !== '1') {
    a.signaling = await localNetwork(a, b)
  }
  for (const app of [a, b]) {
    app.page.setDefaultTimeout(23000)
    app.dispatch = await connectDispatch(t, app)
  }
  await a.page.locator('#group-open').click()
  await a.page.locator('#group-title').fill(title)
  await a.page.locator('#group-alias').fill('阿文')
  await a.page.locator('#confirm').click()
  const pin = (await inviteCode(a.page)).replaceAll(' ', '')
  await enterByName(b.page, '小林', pin)
  await a.page.getByText('允许入群').click()
  await a.page.locator('[data-peer="小林"][data-reachable="yes"]').waitFor()
  await openPanel(b.page)
  await b.page.locator('[data-peer="阿文"][data-reachable="yes"]').waitFor()
  // 手动接单场景需要先撤销默认的只读处理。
  if (!mockConfig) {
    await disableAuto(a.page)
    await disableAuto(b.page)
  }
  return [a, b]
}

test(
  '一键诊断 · 默认仅显示结论，展开详情、重新检测和修改配置时丢弃旧结果',
  { timeout: 30000 },
  async (t) => {
    const { page, app } = await launch(t, 'diagnosis', '', true)
    const win = await app.browserWindow(page)
    await win.evaluate((window) => window.setContentSize(840, 630))
    await page.evaluate(() => {
      window.relayTest = 'pass'
      window.RTCPeerConnection = class {
        createDataChannel() {}
        async createOffer() {}
        async setLocalDescription() {
          const finish = () =>
            this.onicecandidate({
              candidate: window.relayTest === 'fail' ? null : { type: 'relay' },
            })
          if (window.relayTest === 'wait') {
            window.completeProbe = finish
          } else {
            finish()
          }
        }
        close() {}
      }
    })
    const click = (name) => page.getByRole('button', { name, exact: true }).click()
    const modal = page.locator('.net-modal')
    const panel = modal.locator('.diagnosis')
    const status = panel.getByRole('status')
    const shot = async (name) => {
      if (process.env.DIAGNOSIS_SHOTS) {
        await modal.screenshot({
          path: join(process.env.DIAGNOSIS_SHOTS, name + '.png'),
          scale: 'css',
        })
      }
    }
    await click('设置')
    const config = modal.locator('.connection-fields')
    await config.locator('summary').click()
    await config.getByLabel('TURN 中继服务器').fill('turn:probe.invalid:3478')
    await config.getByLabel('中继账号').fill('fixture')
    await config.getByLabel('中继密码').fill('secret-fixture')
    await config.locator('summary').click()
    await click('一键诊断')
    await status.getByText('基础连接正常').waitFor()
    assert.equal(await panel.getAttribute('data-tone'), 'ok')
    assert.doesNotMatch(await panel.innerText(), /群信令|TURN|MCP|待送达/)
    await shot('正常')
    await click('详情')
    await panel.getByText(/已取得中继地址/).waitFor()
    assert.match(await panel.innerText(), /待送达 0 条/)
    assert.doesNotMatch(await panel.innerText(), /secret-fixture/)
    await shot('详情')
    await page.evaluate(() => {
      window.relayTest = 'fail'
    })
    await click('重新检测')
    await status.getByText('基础连接异常').waitFor()
    assert.equal(await panel.getAttribute('data-tone'), 'error')
    assert.equal(await panel.locator('.diagnosis-details').count(), 0)
    await shot('异常')
    await page.evaluate(() => {
      window.relayTest = 'wait'
    })
    await click('重新检测')
    await page.waitForFunction(() => !!window.completeProbe)
    await config.locator('summary').click()
    await config.getByLabel('TURN 中继服务器').fill('turn:another.invalid:3478')
    await page.evaluate(() => window.completeProbe())
    await click('一键诊断')
    await status.getByText('暂无可检测的连接').waitFor()
    assert.equal(await panel.getAttribute('data-tone'), 'idle')
    await click('取消')
    await click('设置')
    await panel.getByRole('button', { name: '一键诊断' }).waitFor()
    assert.equal(await panel.getAttribute('data-tone'), null)
  }
)

test(
  '全局诊断 · 同一成员在后台群走 P2P、当前群走 TURN，详情按群显示实际线路',
  { timeout: 65000, skip: !existsSync('/opt/homebrew/bin/turnserver') },
  async (t) => {
    const owner = await launch(t, 'diagnose-owner', '', true)
    const other = await launch(t, 'diagnose-other')
    const a = owner.page
    const b = other.page
    for (const page of [a, b]) {
      await page.evaluate(() => {
        window.originalRTC = window.RTCPeerConnection
      })
    }
    await localNetwork(owner, other)
    const joinRoom = async (title, trigger, expected) => {
      await a.locator(trigger).click()
      if (trigger !== '#group-open') {
        await a.locator('.group-menu').getByText('创建群聊').click()
      }
      await a.locator('#group-title').fill(title)
      await a.locator('#group-alias').fill('阿文')
      await a.locator('#confirm').click()
      const pin = (await inviteCode(a)).replaceAll(' ', '')
      await enterByName(b, '小林', pin, trigger !== '#group-open')
      await a.getByText('允许入群').click()
      await a.locator('[data-peer="小林"][title*="' + expected + '"]').waitFor()
      await openPanel(b)
      await b.locator('[data-peer="阿文"][data-reachable="yes"]').waitFor()
    }
    await joinRoom('产品讨论', '#group-open', 'WebRTC 直连')
    const relay = await localRelay(t)
    for (const page of [a, b]) {
      await page.evaluate(({ turn, username, password }) => {
        window.RTCPeerConnection = class extends window.originalRTC {
          constructor() {
            super({
              iceServers: [{ urls: turn, username, credential: password }],
              iceTransportPolicy: 'relay',
            })
          }
        }
      }, relay)
    }
    await joinRoom('研发协作', '.section button', 'TURN 中继')
    await a.getByRole('button', { name: '设置', exact: true }).click()
    const modal = a.locator('.net-modal')
    const panel = modal.locator('.diagnosis')
    await panel.getByRole('button', { name: '一键诊断' }).click()
    await panel.getByRole('status').getByText('连接正常', { exact: true }).waitFor()
    assert.doesNotMatch(await modal.innerText(), /小林|P2P|TURN|产品讨论|研发协作/)
    const shot = async (name) => {
      if (process.env.DIAGNOSIS_SHOTS) {
        await modal.screenshot({ path: join(process.env.DIAGNOSIS_SHOTS, name + '.png'), scale: 'css' })
      }
    }
    await a.locator('.toast').waitFor({ state: 'hidden' })
    await shot('全局诊断')
    await panel.getByRole('button', { name: '详情' }).click()
    const rooms = panel.locator('.diagnosis-room')
    assert.equal(await rooms.count(), 2)
    const direct = rooms.filter({ hasText: '产品讨论' })
    const relayed = rooms.filter({ hasText: '研发协作' })
    assert.match(await direct.innerText(), /P2P 直连 1 · 中继 0/)
    assert.match(await relayed.innerText(), /P2P 直连 0 · 中继 1/)
    assert.match(await direct.locator('.diagnosis-member').innerText(), /@小林\s*P2P 直连/)
    assert.match(await relayed.locator('.diagnosis-member').innerText(), /@小林\s*TURN 中继/)
    await shot('多群详情')
    await panel.getByRole('button', { name: '收起' }).click()
    assert.equal(await rooms.count(), 0)
  }
)

test(
  '后台运行 · 关闭窗口后进程及 MCP 仍可用，再次打开保留草稿',
  { skip: process.env.LIVE_EMQX === '1', timeout: 35000 },
  async (t) => {
    const instance = await launch(t, 'trayTest')
    const { app, page } = instance
    const { call } = await connectDispatch(t, instance)
    await page.context().setOffline(true)
    await page.locator('#group-open').click()
    await page.locator('#group-alias').fill('本机')
    await page.locator('#confirm').click()
    await page.locator('.composer textarea').fill('未发送的草稿')
    const state = await page.evaluate(() => window.desk.runtime())
    assert(state.background)
    assert(!state.login)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
    assert.equal(
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()),
      false
    )
    assert.equal((await call('tandem_members')).members.length, 1)
    await app.evaluate(({ app }) => app.emit('activate'))
    await page.locator('.composer textarea').waitFor()
    assert.equal(await page.locator('.composer textarea').inputValue(), '未发送的草稿')
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('button', { name: '一键诊断' }).click()
    await page.locator('.diagnosis').getByText('连接异常').waitFor()
    assert.equal(await page.locator('.diagnosis-details').count(), 0)
    await page.locator('.diagnosis').getByRole('button', { name: '详情' }).click()
    await page
      .locator('.diagnosis')
      .getByText(/最近心跳/)
      .waitFor()
    await page.getByRole('checkbox', { name: '收到回复时提醒原Agent会话' }).uncheck()
    await page.locator('#confirm').click()
    await page.locator('.modal').waitFor({ state: 'detached' })
    assert.equal((await page.evaluate(() => window.desk.runtime())).notifications, false)
    await app.close()
  }
)

test(
  '本机离线发件箱 · 原设备重连、跨重启投递、历史查询和去重',
  { timeout: 75000 },
  async (t) => {
    const [a, b] = await createPair(t, '回传验证')
    const call = a.dispatch.call
    const target = '@小林'
    await openPanel(b.page, 'settings')
    await b.page.locator('.end').click()
    await b.page.locator('#confirm').click()
    await a.page.locator('[data-peer="小林"][data-reachable="no"]').waitFor()
    await call('tandem_status', { target }, true)
    const { ticket, device, project, connected } = await call('tandem_status', {
      target,
      queueIfOffline: true,
    })
    assert.equal(connected, false)
    const args = { ticket, device, project, target, text: '待投递的唯一编号', queueIfOffline: true }
    assert.equal((await call('tandem_assign', args)).state, 'queued')
    assert.equal((await call('tandem_assign', args)).state, 'queued')
    await call('tandem_assign', { ...args, text: '重复编号修改' }, true)
    await a.page.locator('[data-peer="小林"]').click()
    await a.page.locator('.composer textarea').fill('@小林 离线私信测试')
    await a.page.locator('#post').click()
    await a.page.getByText('待发送 · 连通后自动发送').nth(1).waitFor()
    await a.app.close()
    const { page } = await restartMember(a, a.signaling)
    page.setDefaultTimeout(24000)
    await page.getByText('待发送 · 连通后自动发送').nth(1).waitFor()
    assert.equal((await call('tandem_task', { id: ticket })).state, 'queued')
    await b.page.locator('.resume').click()
    await b.page.getByText('离线私信测试', { exact: true }).waitFor()
    await b.page
      .locator('#message-' + ticket)
      .getByRole('button', { name: '回复', exact: true })
      .click()
    await b.page.locator('.modal textarea').fill('原设备成功收到')
    await b.page.locator('#confirm').click()
    await page.getByText('原设备成功收到', { exact: true }).waitFor()
    await page.reload()
    await page.getByText('原设备成功收到', { exact: true }).waitFor()
    await openPanel(page)
    await page.locator('[data-peer="小林"][data-reachable="yes"]').waitFor()
    assert.equal((await call('tandem_task', { id: ticket })).untrustedReply, '原设备成功收到')
    await page.getByRole('button', { name: '搜索本群记录' }).click()
    await page.locator('.history-filter').fill('原设备成功收到')
    assert.equal(await page.locator('article').count(), 1)
    await page.locator('.reply-origin').click()
    await page.locator('#message-' + ticket + ':focus').waitFor()
    assert.equal(await b.page.locator('article:not(.mine)').count(), 2)
    assert.equal(await page.locator('article').count(), 3)
    for (const side of [a, b]) {
      for (const f of readdirSync(side.home).filter((f) => f.startsWith('history.sqlite'))) {
        const raw = readFileSync(join(side.home, f))
        assert(!raw.includes('离线私信测试') && !raw.includes('原设备成功收到'))
      }
    }
  }
)
test(
  '群资料 · 修改群名和本群昵称，同步显示、@ 私信、MCP、重启与凭据隔离',
  { timeout: 115000 },
  async (t) => {
    const [a, b] = await createPair(t, '产品研发组')
    const before = await b.page.evaluate(async () => (await window.desk.roomList())[0])
    assert.equal(before.title, '产品研发组')
    const call = a.dispatch.call
    const stale = await call('tandem_status', { target: '@小林' })
    await b.page.locator('[data-peer="小林"]').click()
    assert.equal(await b.page.locator('#rename-group').count(), 0)
    await b.page.locator('#my-nickname').fill('阿文')
    await b.page.locator('#confirm').click()
    await b.page.getByText(/昵称已被使用/).waitFor()
    await b.page.locator('#my-nickname').fill('林同学')
    await b.page.locator('#confirm').click()
    await a.page.locator('[data-peer="林同学"]').waitFor()
    await a.page.locator('.profile-edit').click()
    await a.page.locator('#my-nickname').fill('文哥')
    await a.page.locator('#rename-group').fill('订单系统协作组')
    await a.page.locator('#confirm').click()
    await b.page.locator('nav').getByText('订单系统协作组').waitFor()
    await b.page.locator('[data-peer="文哥"]').waitFor()
    await call('tandem_status', { target: '@小林' }, true)
    const target = '@林同学'
    const { ticket, device, project } = await call('tandem_status', { target })
    assert.equal(device, stale.device)
    await call('tandem_assign', { target, device, project, ticket, text: '请核对回执状态' })
    await b.page.getByText('请核对回执状态', { exact: true }).waitFor()
    await b.page.locator('[data-peer="文哥"]').click()
    assert.equal(await b.page.locator('.composer textarea').inputValue(), '@文哥 ')
    await b.page.screenshot({ path: 'test-output/nickname012.png' })
    await b.page.reload()
    await openPanel(b.page)
    await b.page.locator('[data-peer="林同学"]').waitFor()
    await b.page.locator('[data-peer="文哥"][data-reachable="yes"]').waitFor()
    const after = await b.page.evaluate(async () => (await window.desk.roomList())[0])
    assert.equal(after.id, before.id)
    assert.equal(after.name, '林同学')
    assert.equal(after.title, '订单系统协作组')
    await call(
      'tandem_assign',
      { target, device, project, ticket: stale.ticket, text: '过期任务' },
      true
    )
  }
)

test(
  '群级权限与提醒 · 群主统一设置，成员不能改，群消息和闲聊默认提醒',
  { timeout: 70000 },
  async (t) => {
    const [a, b] = await createPair(t, '权限演练')
    for (const page of [a.page, b.page]) {
      await openPanel(page, 'settings')
      assert.equal(await page.locator('#room-mode').inputValue(), 'off')
      assert.deepEqual(await page.locator('#room-mode option').allTextContents(), [
        '只读分析',
        '暂停执行',
      ])
      assert.equal(
        await page.locator('#member-access,#automatic,[data-trust],[data-mode]').count(),
        0
      )
    }
    const owner = a.page.locator('#room-mode')
    const guest = b.page.locator('#room-mode')
    assert.equal(await guest.isDisabled(), true)
    for (const limit of ['read', 'off']) {
      await owner.selectOption(limit)
      await b.page.waitForFunction(
        (value) => document.querySelector('#room-mode')?.value === value,
        limit
      )
      assert.equal(await guest.inputValue(), limit)
    }
    const card = await b.page.evaluate(async () => (await window.desk.roomList())[0])
    assert.deepEqual(card.allowed, [])
    assert.equal(card.autoRead, false)
    assert.equal(card.mode, 'off')
    assert.equal(await b.page.evaluate(() => typeof window.desk.roomAllow), 'undefined')
    const denied = await b.page.evaluate(
      (id) =>
        window.desk.agents({
          op: 'groupGrant',
          groupId: id,
          principal: 'AA000001',
          mode: 'local',
          revision: 0,
        }),
      card.id
    )
    assert.equal(denied.ok, false)
    const blocked = await b.page.evaluate(async (id) => {
      const room = await window.desk.roomRead(id)
      room.directory.policy = { kind: 'team', mode: 'read', revision: 99 }
      try {
        await window.desk.roomSave(room, false)
        return false
      } catch {
        return true
      }
    }, card.id)
    assert.ok(blocked)
    for (const page of [a.page, b.page]) {
      await page.locator('#settings-toggle').click()
      assert.equal((await page.evaluate(() => window.desk.runtime())).alerts, true)
    }
    for (const [text, title] of [
      ['联调开始', '收到群消息'],
      ['@小林 你好', '收到新私信'],
    ]) {
      await a.page.locator('.composer textarea').fill(text)
      await a.page.locator('#post').click()
      const notice = b.page.locator('.arrival')
      await notice.getByText(title + ' · @阿文').waitFor()
      assert.ok(!(await notice.innerText()).includes(text))
      await notice.getByText('查看').click()
      await b.page.locator('[id^=message-]:focus').waitFor()
    }
  }
)

test('群工作目录 · 两端各自选择目录，接单范围与回传绑定原成员', { timeout: 95000 }, async (t) => {
  const [a, b] = await createPair(t, '支付联调')
  const folders = []
  for (const { app, page, home } of [a, b]) {
    const path = join(home, '本地目录 & 中文')
    mkdirSync(path)
    folders.push(path)
    await app.evaluate(({ dialog }, p) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] })
    }, path)
    await openPanel(page, 'settings')
    await page.locator('#group-workdir').click()
    await page.locator('#confirm').click()
    await page.locator('.modal').waitFor({ state: 'hidden' })
  }
  const target = '@小林'
  const { call } = a.dispatch
  const { ticket, project, device } = await call('tandem_status', { target })
  const text = '请核查模拟请求'
  await call('tandem_assign', { target, device, project, ticket, text })
  await b.page.getByText(text, { exact: true }).waitFor()
  const incoming = b.page.locator('.arrival')
  await incoming.getByText('收到新任务 · @阿文').waitFor()
  assert.ok(!(await incoming.innerText()).includes(text))
  await incoming.getByText('查看').click()
  await b.page.locator('#message-' + ticket + ':focus').waitFor()
  const peer = b.dispatch
  const identity = await classify(peer.call, ticket)
  const accept = { project, id: ticket, device: identity.device, session: identity.session }
  await peer.call('tandem_accept', { ...accept, workspace: folders[0] }, true)
  const taken = await peer.call('tandem_accept', { ...accept, workspace: folders[1] })
  assert.equal(taken.state, 'accepted')
  const report = {id:ticket,claim:taken.claim,phase:'command'}
  await peer.call('tandem_progress',{...report, claim:ticket},true)
  assert.equal((await peer.call('tandem_progress',report)).state,'reported')
  const chip = a.page.locator('#message-' + ticket + ' .agent-activity')
  await chip.filter({hasText:'正在执行命令'}).waitFor({timeout:5000})
  const status = await call('tandem_task',{id:ticket})
  assert.equal(status.progress.phase,'command')
  assert.equal(status.progress.stale,false)
  if (process.env.WORK_PROGRESS_SHOT) {
    await a.page.locator('#message-' + ticket).screenshot({path:process.env.WORK_PROGRESS_SHOT})
  }
  const done = {
    id: ticket,
    claim: taken.claim,
    outcome: 'blocked',
    summary: '缺少脱敏样例，暂时无法复现。',
  }
  assert.equal((await peer.call('tandem_complete', done)).state, 'confirmed')
  assert.equal((await call('tandem_task', { id: ticket })).untrustedReply, '受阻 · ' + done.summary)
  await chip.waitFor({state:'detached'})
  await peer.call('tandem_progress',report,true)
  assert.equal((await call('tandem_task',{id:ticket})).progress,undefined)
  if (process.env.COWORK_TASK_SHADOW === '1') {
    const { DatabaseSync } = await import('node:sqlite')
    for (const side of [a, b]) {
      const db = new DatabaseSync(join(side.home, 'history.sqlite'), { readOnly: true })
      try {
        assert.deepEqual(
          db
            .prepare('SELECT state FROM cw_tasks')
            .all()
            .map((r) => r.state),
          side === a ? [] : ['FAILED']
        )
        assert.equal(db.prepare('SELECT count(*) n FROM cw_operations').get().n, 1)
      } finally {
        db.close()
      }
    }
  }
  assert.equal(await incoming.count(), 0)
  const reply = a.page.locator('.arrival')
  await reply.getByText('收到新回复 · @小林').waitFor()
  await a.page.screenshot({ path: 'test-output/received.png', scale: 'css' })
  await reply.getByText('查看').click()
  await a.page.locator('#reply-' + ticket + ':focus').waitFor()
  await b.page.getByRole('button', { name: '设置', exact: true }).click()
  await b.page.getByRole('checkbox', { name: '收到群消息、私信、任务或回复时提醒我' }).uncheck()
  await b.page.locator('#confirm').click()
  await b.page.locator('.modal').waitFor({ state: 'hidden' })
  const next = await call('tandem_status', { target })
  const followUp = '请核查另一笔模拟请求'
  await call('tandem_assign', { target, device, project, ticket: next.ticket, text: followUp })
  await b.page.getByText(followUp, { exact: true }).waitFor()
  assert.equal((await b.page.evaluate(() => window.desk.runtime())).alerts, false)
  assert.equal(await incoming.count(), 0)
  for (const path of folders) {
    assert.deepEqual(readdirSync(path), [])
  }
})
test(
  '独立临时配置 · MCP 启停与本机通道鉴权 · 同名服务保护',
  { skip: process.env.LIVE_EMQX === '1', timeout: 30000 },
  async (t) => {
    const a = await launch(t, 'mcp', '# 保留其他配置\n[mcp_servers.elsewhere]\ncommand = "other"')
    const { page, home } = a
    const { call, cfg, original, server } = await connectDispatch(t, a)
    assert.deepEqual(await call('tandem_status'), { connected: false })
    await call(
      'tandem_assign',
      { device: 'AA112233', project: 'orders-demo', ticket: 'e'.repeat(32), text: '断线不补发' },
      true
    )
    const endpoint = join(home, 'dispatch.json')
    const { socketPath, token } = JSON.parse(readFileSync(endpoint, 'utf8'))
    assert.equal(statSync(endpoint).mode & 0o777, 0o600)
    assert(!readFileSync(cfg, 'utf8').includes(token))
    const auth = await new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath,
          method: 'POST',
          path: '/dispatch',
          headers: { Authorization: 'Bearer wrong', 'Content-Type': 'application/json' },
        },
        (res) => {
          res.resume()
          resolve(res.statusCode)
        }
      )
      req.on('error', reject)
      req.end('{"op":"status"}')
    })
    assert.equal(auth, 403)
    const toggle = page.getByRole('checkbox', { name: '开启协作' })
    await page.getByText('设置', { exact: true }).click()
    assert(await toggle.isChecked())
    await toggle.uncheck()
    await page.getByText('取消', { exact: true }).click()
    assert(existsSync(endpoint))
    await page.getByText('设置', { exact: true }).click()
    assert(await toggle.isChecked())
    await toggle.uncheck()
    await page.setViewportSize({ width: 840, height: 630 })
    assert(
      await page.locator('#confirm').evaluate((button) => {
        const bounds = button.getBoundingClientRect()
        return (
          bounds.bottom <= innerHeight &&
          document.elementFromPoint(bounds.x + 10, bounds.y + 10) === button
        )
      })
    )
    await page.screenshot({ path: 'test-output/dispatch-settings.png' })
    await page.locator('#confirm').click()
    await page.locator('.modal').waitFor({ state: 'hidden' })
    assert(!existsSync(endpoint))
    assert.equal(readFileSync(cfg, 'utf8'), original)
    await call('tandem_status', {}, true)
    const old = {
      ...server,
      enabled_tools: ['tandem_status', 'tandem_assign', 'tandem_task'],
      tools: { tandem_assign: { approval_mode: 'prompt' } },
    }
    const legacy =
      original +
      '\n# >>> Tandem Desk / tandem_dispatch >>>\n' +
      stringify({ mcp_servers: { tandem_dispatch: old } }) +
      '# <<< Tandem Desk / tandem_dispatch <<<\n'
    writeFileSync(cfg, legacy)
    await page.getByText('设置', { exact: true }).click()
    await toggle.check()
    assert.equal(readFileSync(cfg, 'utf8'), legacy)
    await page.locator('#confirm').click()
    await page.locator('.modal').waitFor({ state: 'hidden' })
    assert.equal(
      parse(readFileSync(cfg, 'utf8')).mcp_servers.cowork.enabled_tools.length,
      12
    )
    assert.deepEqual(await call('tandem_status'), { connected: false })
    await page.evaluate(() => window.desk.setDispatch(false))
    assert.equal(readFileSync(cfg, 'utf8'), original)
    const v08Tools={...old.tools,tandem_accept:{approval_mode:'prompt'},tandem_complete:{approval_mode:'approve'}}
    const v08Server = {
      ...server,
      tools: v08Tools,
      enabled_tools: [...old.enabled_tools,'tandem_inbox','tandem_accept','tandem_complete','tandem_members'],
    }
    const v08 = legacy.replace(
      stringify({ mcp_servers: { tandem_dispatch: old } }),
      stringify({ mcp_servers: { tandem_dispatch: v08Server } })
    )
    writeFileSync(cfg, v08)
    assert.equal((await page.evaluate(() => window.desk.dispatchInfo())).mode, 'upgrade')
    assert.equal((await page.evaluate(() => window.desk.setDispatch(true))).mode, 'on')
    assert(readFileSync(cfg, 'utf8').includes('cowork_classify'))
    await page.evaluate(() => window.desk.setDispatch(false))
    assert.equal(readFileSync(cfg, 'utf8'), original)
    const oldReceiver = {
      ...v08Server,
      enabled_tools: v08Server.enabled_tools.filter((n) => n !== 'tandem_members'),
    }
    const v06 = legacy.replace(
      stringify({ mcp_servers: { tandem_dispatch: old } }),
      stringify({ mcp_servers: { tandem_dispatch: oldReceiver } })
    )
    writeFileSync(cfg, v06)
    assert.equal((await page.evaluate(() => window.desk.dispatchInfo())).mode, 'upgrade')
    assert.equal((await page.evaluate(() => window.desk.setDispatch(true))).mode, 'on')
    assert.equal(readFileSync(cfg, 'utf8').includes('cowork_members'), true)
    await page.evaluate(() => window.desk.setDispatch(false))
    assert.equal(readFileSync(cfg, 'utf8'), original)
    const foreign = original + '\n[mcp_servers.tandem_dispatch]\ncommand="custom"\n'
    writeFileSync(cfg, foreign)
    await page.getByText('设置', { exact: true }).click()
    await page.getByText(/Codex 配置冲突/).waitFor()
    assert.equal(await toggle.count(), 0)
    await page.locator('#confirm').click()
    await page.locator('.modal').waitFor({ state: 'hidden' })
    assert.equal(readFileSync(cfg, 'utf8'), foreign)
  }
)
test(
  '启动自动配置 · 尊重手动停用和同名服务，允许在设置中恢复',
  { skip: process.env.LIVE_EMQX === '1', timeout: 30000 },
  async (t) => {
    const custom = '[mcp_servers.tandem_dispatch]\ncommand="custom"\n'
    const conflict = await launch(t, 'conflict', custom)
    assert.equal((await conflict.page.evaluate(() => window.desk.dispatchInfo())).mode, 'conflict')
    assert(!existsSync(join(conflict.home, 'dispatch.json')))
    assert.equal(readFileSync(join(conflict.home, 'test-codex/config.toml'), 'utf8'), custom)
    const { home, page } = await launch(t, 'opt-out', '', true)
    const cfg = join(home, 'test-codex/config.toml')
    assert(!existsSync(cfg))
    assert(!existsSync(join(home, 'dispatch.json')))
    await page.getByText('设置', { exact: true }).click()
    const toggle = page.getByRole('checkbox', { name: '开启协作' })
    await page.getByRole('checkbox', { name: '登录时启动' }).waitFor()
    assert(!(await toggle.isChecked()))
    await toggle.scrollIntoViewIfNeeded()
    await toggle.check()
    await page.locator('#confirm').click()
    await page.locator('.modal').waitFor({ state: 'hidden' })
    assert.equal((await page.evaluate(() => window.desk.dispatchInfo())).mode, 'on')
    assert(existsSync(cfg))
    assert.equal(JSON.parse(readFileSync(join(home, 'desk.json'), 'utf8')).mcpOptOut, false)
  }
)
test(
  '常驻菜单 · 离线入口、收起展开、群聊草稿和群工具',
  { skip: process.env.LIVE_EMQX === '1', timeout: 35000 },
  async (t) => {
    const { app, page } = await launch(t, 'workspace-menu')
    const win = await app.browserWindow(page)
    await win.evaluate((w) => w.setContentSize(840, 630))
    await page.context().setOffline(true)
    const side = page.locator('.workspace-sidebar')
    const menu = (name) => side.getByRole('button', { name, exact: true })
    const active = async (name) => {
      await menu(name).click()
      await side.locator('[aria-current=page]').filter({ hasText: name }).waitFor()
      assert.ok(await page.locator('main').isHidden())
    }
    await active('任务中心')
    await page.locator('.work-connection button').click()
    await page.locator('.group-menu').getByText('创建群聊').click()
    await page.locator('#group-title').fill('桌面端研发群')
    await page.locator('#group-alias').fill('小林')
    await page.locator('#confirm').click()
    const draft = page.locator('.composer textarea')
    await draft.fill('未发送的群聊草稿')
    await page.locator('#members-toggle').click()
    assert.equal(await page.locator('#member-access').count(), 0)
    await openPanel(page, 'settings')
    await page.locator('#group-tools').click()
    const chosen = page.getByLabel('选择协作群')
    await chosen.waitFor()
    assert.equal(
      await chosen.inputValue(),
      (await page.evaluate(() => window.desk.roomList()))[0].id
    )
    await active('待我审批')
    await page.locator('#group-panel').waitFor({ state: 'hidden' })
    await active('执行记录')
    await active('Agent 管理')
    await page.getByRole('button', { name: 'AI 工具', exact: true }).click()
    await page.locator('.am-proxy-chip').first().waitFor()
    const width = (await side.boundingBox()).width
    await side.locator('.workspace-toggle').click()
    assert.ok((await side.boundingBox()).width < width)
    await menu('手机与权限').click()
    await page.locator('#phone-pairing').waitFor()
    await side.locator('.workspace-toggle').click()
    assert.equal((await side.boundingBox()).width, width)
    await side.locator('.resume').click()
    await draft.waitFor()
    assert.equal(await draft.inputValue(), '未发送的群聊草稿')
    await active('任务中心')
    await page.keyboard.press('Escape')
    await draft.waitFor()
    assert.equal(await draft.inputValue(), '未发送的群聊草稿')
  }
)

test(
  'Agent 管理 · 桌面真实 IPC 和默认关闭的出站权限',
  { skip: process.env.LIVE_EMQX === '1', timeout: 30000 },
  async (t) => {
    const { page } = await launch(t, 'agent-settings')
    await page.getByRole('button', { name: 'Agent 管理', exact: true }).click()
    const panel = page.getByRole('region', { name: '助手与权限' })
    await panel.getByRole('button', { name: '新建第一个 Agent', exact: true }).waitFor()
    await panel.getByRole('button', { name: 'AI 工具',exact:true }).click()
    await panel.getByRole('button', { name: '添加 AI 工具' }).waitFor()
    await panel.getByText('DeepSeek Harness', { exact: true }).first().waitFor()
    const first = await page.evaluate(() => window.desk.agents({ op: 'status' }))
    assert.equal(first.ok, true)
    assert.equal(first.state.outbound, false)
    assert.deepEqual(
      first.state.agents.map((a) => a.kind),
      ['codex', 'dsh']
    )
    assert.equal(first.state.phone.devices.length, 0)
    assert.equal(
      (await page.evaluate(() => window.desk.agents({ op: 'status', principal: 'spoof' }))).ok,
      false
    )
    await page.screenshot({ path: 'test-output/agent-manager.png', scale: 'css' })
    await page.getByRole('button', { name: '返回群聊' }).click()
    await panel.waitFor({ state: 'hidden' })
  }
)

test(
  '设置弹窗 · 标题栏重叠时仍可点击关闭，滚动和缩放窗口后恢复拖动区',
  { skip: process.env.LIVE_EMQX === '1', timeout: 30000 },
  async (t) => {
    const { page, app } = await launch(t, 'settings-close')
    const header = page.locator('main > header')
    const settings = page.getByRole('button', { name: '设置', exact: true })
    const dialog = page.locator('.net-modal')
    const close = dialog.getByRole('button', { name: '关闭', exact: true })
    const window = await app.browserWindow(page)
    for (const [width, height, scroll, offset] of [
      [1080, 742, 1, 0],
      [840, 630, 0, -12],
      [1080, 742, 0.5, 12],
    ]) {
      await window.evaluate((win, size) => win.setContentSize(...size), [width, height])
      await settings.click()
      await dialog.getByText('登录时启动', { exact: true }).waitFor()
      // 展开中继配置，使精简后的设置仍覆盖标题栏重叠和长表单滚动场景。
      await dialog.locator('.connection-fields summary').click()
      await dialog.locator('.net-body').evaluate((body, fraction) => {
        body.scrollTop = (body.scrollHeight - body.clientHeight) * fraction
      }, scroll)
      const box = await close.boundingBox()
      const x = box.x + box.width / 2
      const y = box.y + box.height / 2
      assert.ok(y < (await header.boundingBox()).height, '覆盖关闭按钮与窗口拖动区重叠的场景')
      await checkDialogButton(page, '关闭')
      await page.mouse.click(x + offset, y + offset)
      await dialog.waitFor({ state: 'hidden' })
      assert.equal(await header.evaluate(dragRegion), 'drag')
    }
  }
)

test(
  '多层弹窗 · Agent 表单阻止拖动，返回、关闭与取消后逐层恢复',
  { skip: process.env.LIVE_EMQX === '1', timeout: 30000 },
  async (t) => {
    const { app, page } = await launch(t, 'nested-dialogs')
    const win = await app.browserWindow(page)
    await win.evaluate((w) => w.setContentSize(840, 630))
    const click = (name) => page.getByRole('button', { name, exact: true }).click()
    await click('Agent 管理')
    await click('AI 工具')
    const top = page.locator('.am-workspace > .am-heading')
    assert.equal(await top.evaluate(dragRegion), 'drag')
    await click('添加 AI 工具')
    const sheet = page.locator('.am-sheet')
    await sheet.getByText('自定义 AI 工具', { exact: true }).click()
    await sheet.getByText('本机程序', { exact: true }).click()
    assert.equal(await top.evaluate(dragRegion), 'no-drag')
    await sheet.locator('.am-body').evaluate((body) => {
      body.scrollTop = body.scrollHeight
    })
    await checkDialogButton(page, '上一步')
    await checkDialogButton(page, '关闭对话框')
    await click('上一步')
    await click('关闭对话框')
    await sheet.waitFor({ state: 'hidden' })
    assert.equal(await top.evaluate(dragRegion), 'drag')
    await click('设置')
    assert.equal(await top.evaluate(dragRegion), 'no-drag')
    await checkDialogButton(page, '关闭')
    await click('取消')
    await page.locator('.overlay').waitFor({ state: 'hidden' })
    await click('返回群聊')
    await page.locator('main > header').waitFor()
    assert.equal(await page.locator('main > header').evaluate(dragRegion), 'drag')
  }
)

test(
  '群聊弹窗 · 新消息不挡侧栏或搜索关闭按钮，长表单底部仍能关闭',
  { skip: process.env.LIVE_EMQX === '1', timeout: 30000 },
  async (t) => {
    const { app, page } = await launch(t, 'group-dialogs')
    const win = await app.browserWindow(page)
    await win.evaluate((w) => w.setContentSize(840, 630))
    await page.context().setOffline(true)
    const click = (name) => page.getByRole('button', { name, exact: true }).click()
    await page.locator('#group-open').click()
    await checkDialogButton(page, '关闭')
    await page.locator('#group-alias').fill('本机')
    await page.locator('#confirm').click()
    await openPanel(page)
    const [{ id }] = await page.evaluate(() => window.desk.roomList())
    await win.evaluate((w, room) => {
      w.webContents.send('arrival', { room, key: '1', title: '收到新任务', from: '同事' }, false)
    }, id)
    await page.locator('.arrival').waitFor()
    await checkButton(page, '关闭侧栏')
    await checkButton(page, '关闭提醒')
    await click('关闭侧栏')
    await click('搜索本群记录')
    await checkButton(page, '关闭搜索')
    await click('关闭搜索')
    await click('关闭提醒')
    await click('修改群资料')
    await checkDialogButton(page, '关闭')
    await click('关闭')
    await openPanel(page, 'settings')
    await page.locator('#group-runtime').click()
    await page.locator('.grant-directory').waitFor()
    await win.evaluate((w) => w.webContents.setZoomFactor(1.75))
    const scrolled = await page.locator('.modal-body').evaluate((body) => {
      body.scrollTop = body.scrollHeight
      return body.scrollTop
    })
    assert.ok(scrolled > 0, '放大后表单正文应可滚动')
    await checkDialogButton(page, '关闭')
    await checkButton(page, '取消')
    await click('关闭')
    await win.evaluate((w) => w.webContents.setZoomFactor(1))
    await click('暂离群聊')
    await checkDialogButton(page, '关闭')
    await click('暂离')
    await page.locator('#group-open').waitFor()
    await click('忘记群组')
    await checkDialogButton(page, '关闭')
    await click('取消')
    assert.equal(await page.locator('.resume').count(), 1)
    assert.equal(await page.locator('main > header').evaluate(dragRegion), 'drag')
  }
)

test(
  '桌面端首次打开和设置检查',
  { skip: process.env.LIVE_EMQX === '1', timeout: 30000 },
  async (t) => {
    const { page } = await launch(t, 'C')
    assert.equal(await page.locator('.connect h1').innerText(), '和 Agents 一起工作')
    await page.screenshot({ path: 'test-output/start.png' })
    assert.equal(await page.locator('#joincode,#create').count(), 0)
    assert.equal(await page.getByText('本机项目').count(), 0)
    assert.equal(await page.getByRole('button', { name: '添加项目' }).count(), 0)
    assert(await page.locator('.connect img').evaluate((el) => el.naturalWidth > 0))
    await page.getByRole('button', { name: '设置', exact: true }).click()
    for (const name of [
      '开启协作',
      '登录时启动',
      '收到群消息、私信、任务或回复时提醒我',
      '收到回复时提醒原Agent会话',
    ]) {
      await page.getByRole('checkbox', { name, exact: true }).waitFor()
    }
    const alerts = page.getByRole('checkbox', { name: '收到群消息、私信、任务或回复时提醒我' })
    assert.ok(await alerts.isChecked())
    const fields = page.locator('.net-fields input')
    assert.equal(await fields.first().isVisible(), false)
    await page.screenshot({ path: 'test-output/settings.png', scale: 'css' })
    await page.getByText('连接配置', { exact: true }).click()
    assert.equal(await fields.first().inputValue(), 'wss://localhost:8084/mqtt')
    assert.equal(await page.getByRole('button', { name: '自托管' }).getAttribute('aria-pressed'), 'true')
    assert.ok(await page.getByRole('button', { name: '官方服务' }).isDisabled())
    assert.ok(await page.getByRole('button', { name: /查看源代码/ }).isVisible())
    assert.equal(await fields.nth(3).inputValue(), '')
    assert.equal(await fields.nth(4).inputValue(), '')
    assert.equal(await fields.nth(4).getAttribute('type'), 'password')
    await fields.nth(3).fill('demo')
    await fields.nth(4).fill('example-only')
    await fields.nth(2).fill('turn:example.invalid:3478')
    assert.equal(await fields.nth(3).inputValue(), '')
    assert.equal(await fields.nth(4).inputValue(), '')
    await page.getByRole('button', { name: '恢复默认设置' }).click()
    await alerts.uncheck()
    await page.locator('#confirm').click()
    await page.locator('.modal').waitFor({ state: 'hidden' })
    const runtime = await page.evaluate(() => window.desk.runtime())
    assert.equal(runtime.alerts, false)
    assert.equal(runtime.notifications, true)
    const network = await page.evaluate(async () => (await window.desk.settings()).net)
    assert.ok(!network.username && !network.password)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    assert.equal(await fields.first().isVisible(), false)
    await alerts.waitFor()
    assert.equal(await alerts.isChecked(), false)
    await page.getByRole('button', { name: '取消', exact: true }).click()
    await page.locator('#group-open').click()
    await page.locator('#group-alias').fill('@同事')
    await page.locator('#confirm').click()
    await page.locator('.warn').waitFor()
  }
)
async function restartMember(instance, signaling, timeout) {
  const { home } = instance
  let entry = resolve('.')
  if (signaling) {
    // 已入群的设备在页面加载后立即重连。先挂上测试信令，再放行应用原本的首次加载。
    entry = join(home, 'restart.cjs')
    writeFileSync(
      entry,
      `
      const { BrowserWindow } = require('electron')
      const load = BrowserWindow.prototype.loadFile
      const ready = new Promise(resolve => { globalThis.startTestWindow = resolve })
      BrowserWindow.prototype.loadFile = function(...args) {
        return ready.then(() => load.apply(this, args))
      }
      require(${JSON.stringify(resolve('build/main.cjs'))})`
    )
  }
  const app = await _electron.launch({
    args: [entry],
    timeout,
    env: { ...process.env, DESK_TEST_HOME: home, DESK_TEST_VAULT: vaultKey },
  })
  try {
    if (signaling) {
      await app.context().routeWebSocket(/^wss:\/\//, signaling)
      await app.context().addInitScript(localRTC)
      await app.evaluate(() => globalThis.startTestWindow())
    }
    const restored = { app, page: await app.firstWindow() }
    instance.apps.push(restored)
    return restored
  } catch (error) {
    await app.close().catch(() => {})
    throw error
  }
}
function localRTC() {
  const Peer = window.RTCPeerConnection
  window.RTCPeerConnection = class extends Peer {
    constructor(config) {
      super({ ...config, iceServers: [] })
    }
  }
}
// 隔离的桌面进程走本地 WebRTC，MQTT 信令只在测试内存中交换。
async function localNetwork(...clients) {
  const signaling = localSignal()
  for (const { page } of clients) {
    await page.routeWebSocket(/^wss:\/\//, signaling)
    // 群资料用例会重新加载渲染进程，重载后也不能使用外部 STUN 或 TURN。
    await page.addInitScript(localRTC)
    await page.evaluate(localRTC)
  }
  return signaling
}
function localSignal() {
  const topics = new Map()
  return (ws) => {
    const parser = mp.parser({ protocolVersion: 5 })
    const send = (packet) => ws.send(mp.generate(packet, { protocolVersion: 5 }))
    ws.onClose(() => topics.delete(ws))
    ws.onMessage((data) => parser.parse(data))
    parser.on('packet', (p) => {
      switch (p.cmd) {
        case 'connect':
          send({ cmd: 'connack', reasonCode: 0, sessionPresent: false })
          break
        case 'subscribe':
          topics.set(ws, p.subscriptions[0].topic)
          send({ cmd: 'suback', messageId: p.messageId, granted: [p.subscriptions[0].qos] })
          break
        case 'publish':
          for (const [client, topic] of topics) {
            if (topic === p.topic) {
              client.send(
                mp.generate(
                  { cmd: 'publish', topic, payload: p.payload, qos: 0 },
                  { protocolVersion: 5 }
                )
              )
            }
          }
          if (p.qos === 1) {
            send({ cmd: 'puback', messageId: p.messageId, reasonCode: 0 })
          }
          break
        case 'pingreq':
          send({ cmd: 'pingresp' })
          break
      }
    })
  }
}

test(
  '加入群聊时仅接受在线邀请的回应，昵称提交前可返回换码',
  { timeout: 40000 },
  async (t) => {
    const host = await launch(t, 'inviter')
    const client = await launch(t, 'invited')
    await localNetwork(host, client)
    const page = client.page
    page.setDefaultTimeout(15000)
    await enterByName(host.page, '松鼠')
    const digits = (await inviteCode(host.page)).replaceAll(' ', '')
    const missing = String((Number(digits) + 1) % 100000000).padStart(8, '0')
    const field = page.getByLabel('群验证码')
    const verify = page.locator('#confirm')
    await page.locator('#group-join').click()
    assert(await verify.isDisabled())
    await page.locator('.modal').screenshot({ path: 'test-output/enter-code.png', scale: 'css' })
    await field.fill(missing + '1')
    assert(await verify.isDisabled())
    await field.fill(missing)
    await verify.click()
    await page.getByText('正在验证…').waitFor()
    await page.getByRole('button', { name: '取消', exact: true }).click()
    await page.locator('#group-join').click()
    assert.equal(await field.inputValue(), '')
    await field.fill(missing)
    await field.press('Enter')
    await page.getByRole('alert').filter({ hasText: '未收到群主回应' }).waitFor()
    assert.equal(await page.locator('#group-alias').count(), 0)
    const formatted = digits.replace(/(....)(....)/, '$1-$2')
    await field.fill(formatted)
    await verify.click()
    const name = page.getByLabel('我在群里的昵称')
    await name.waitFor()
    assert.equal(await name.inputValue(), '')
    assert.equal(await field.count(), 0)
    await page.locator('.modal').screenshot({ path: 'test-output/enter-name.png', scale: 'css' })
    await name.fill('昵称@')
    await verify.click()
    await page.getByText(/昵称限 1 至 16/).waitFor()
    await page.getByText('更换验证码').click()
    assert.equal(await page.locator('#group-alias').count(), 0)
    assert.equal(await field.inputValue(), '')
    assert.equal(await host.page.locator('.approvals').count(), 0)
    assert.deepEqual(await page.evaluate(() => window.desk.roomList()), [])
    await field.fill(digits)
    await verify.click()
    await name.fill('云雀')
    await name.press('Enter')
    await host.page.locator('.approvals').filter({ hasText: '云雀' }).getByText('允许入群').click()
    await page.locator('#members-toggle').waitFor()
  }
)

test(
  '群聊右栏 · 双端邀请、折叠与搜索，入群自动处理私信并保留关闭设置',
  { timeout: 50000 },
  async (t) => {
    const owner = await launch(t, 'panelOwner')
    const guest = await launch(t, 'panelGuest')
    const a = owner.page
    const b = guest.page
    await localNetwork(owner, guest)
    for (const { app, page } of [owner, guest]) {
      await app.evaluate(({ ipcMain }) => {
        globalThis.received = []
        ipcMain.removeHandler('runAuto')
        ipcMain.handle('runAuto', (_, data) => {
          globalThis.received.push(data.text)
          return { kind: 'result', text: '只读分析已完成，未发现重复记录。' }
        })
      })
    }
    await a.locator('#group-open').click()
    await a.locator('#group-alias').fill('小林')
    await a.locator('#group-title').fill('产品研发群')
    await a.locator('#confirm').click()
    await a.locator('#members-toggle').waitFor()
    assert.equal(
      await a
        .locator('#group-panel,#automatic,#auto-group,#group-code,#invite-member,.history-filter')
        .count(),
      0
    )
    await openPanel(a, 'settings')
    assert(await a.locator('#auto-group').isChecked())
    assert.equal(await a.locator('#room-mode').inputValue(),'read')
    assert.equal(await a.locator('#automatic').count(),0)
    const code = await inviteCode(a)
    await a.locator('#members-toggle').click()
    await enterByName(b, '周宁', code)
    await a.getByText('允许入群').waitFor()
    assert.equal(await a.locator('#group-panel').count(), 0)
    await a.getByText('允许入群').click()
    await openPanel(b)
    await b.locator('[data-peer="小林"][data-reachable="yes"]').waitFor()
    assert.equal(await b.locator('#invite-member,#group-code').count(), 0)
    for (const page of [a, b]) {
      const [card] = await page.evaluate(() => window.desk.roomList())
      assert(card.auto && card.autoRead)
      assert.equal(card.allowed.length, 1)
      assert.equal(card.local, undefined)
    }
    await b.keyboard.press('Escape')
    const send = async (page, body) => {
      await page.locator('.composer textarea').fill(body)
      await page.locator('#post').click()
    }
    await send(a, '今天下午三点一起过一遍新版的群聊体验，大家方便吗？')
    await b.locator('article').first().waitFor()
    await send(b, '可以，我把手机配对的流程也整理好了。')
    await a.getByText('可以，我把手机配对的流程也整理好了。').waitFor()
    await send(a, '好，先看手机配对，再看群聊。')
    await b.getByText('好，先看手机配对，再看群聊。').waitFor()
    await send(b, '收到，会议室已经订好了。')
    await a.getByText('收到，会议室已经订好了。').waitFor()
    await b.mouse.move(20, 20)
    const checkPalette = async (selector) => {
      const colors = await b
        .locator(selector)
        .evaluateAll((nodes) => nodes.map((n) => getComputedStyle(n).backgroundColor))
      assert(colors.length > 0)
      for (const color of colors) {
        const [r, g, b] = color.match(/\d+/g)
        assert(r === g && g === b, color)
      }
    }
    const background = (selector) =>
      b
        .locator(selector)
        .first()
        .evaluate((node) => getComputedStyle(node).backgroundColor)
    assert.equal(await background('.saved-row.current'), 'rgb(224, 241, 235)')
    assert.equal(await background('.mine .bubble'), 'rgb(225, 241, 235)')
    assert.equal(await background('article:not(.mine) .bubble'), 'rgb(242, 244, 244)')
    assert.equal(await background('.mine .chat-avatar'), 'rgb(32, 79, 70)')
    await b
      .locator('#post')
      .evaluate((button) =>
        Promise.all(button.getAnimations().map((animation) => animation.finished))
      )
    assert.equal(await background('#post'), 'rgb(133, 157, 150)')
    await b.screenshot({ path: 'test-output/chat-default.png' })
    await openPanel(b, 'settings')
    await b.mouse.move(20, 20)
    await b.evaluate(() => Promise.all(document.getAnimations().map((x) => x.finished)))
    await checkPalette('#auto-group, #settings-toggle')
    await b.screenshot({ path: 'test-output/chat-settings.png' })
    assert.equal(await b.locator('.memberlist').count(), 0)
    await openPanel(b)
    await b.mouse.move(20, 20)
    await b.evaluate(() => Promise.all(document.getAnimations().map((x) => x.finished)))
    assert(
      await b
        .locator('.member-name small')
        .evaluateAll((nodes) => nodes.every((n) => n.scrollWidth <= n.clientWidth))
    )
    await b.screenshot({ path: 'test-output/chat-members.png' })
    await b.locator('[data-peer="小林"]').click()
    assert.equal(await b.locator('#group-panel').count(), 0)
    assert.equal(await b.locator('.composer textarea').inputValue(), '@小林 ')
    await send(b, '@小林 请检查是否有重复记录')
    await b
      .locator('.reply')
      .getByText(/只读分析已完成/)
      .waitFor()
    const received = () => owner.app.evaluate(() => globalThis.received)
    assert.deepEqual(await received(), ['请检查是否有重复记录'])
    await b.keyboard.press('Control+f')
    await b.locator('.history-filter').fill('会议室')
    assert.equal(await b.locator('article').count(), 1)
    await b.keyboard.press('Escape')
    await b.locator('.history-filter').waitFor({ state: 'detached' })
    await b.setViewportSize({ width: 840, height: 630 })
    await openPanel(b, 'settings')
    assert(await b.locator('.drawer-shade').isVisible())
    assert(await b.locator('.group-panel').evaluate((el) => el.scrollWidth <= el.clientWidth))
    await b.locator('.drawer-shade').click({ position: { x: 40, y: 30 } })
    await b.locator('#group-panel').waitFor({ state: 'detached' })
    await disableAuto(a)
    await send(b, '@小林 已关闭自动处理')
    await a.getByText('已关闭自动处理', { exact: true }).waitFor()
    await openPanel(a, 'settings')
    assert.deepEqual(await received(), ['请检查是否有重复记录'])
    await a.locator('#auto-group').uncheck()
    await a.locator('#auto-group:not(:checked)').waitFor()
    await a.reload()
    await a.locator('.resume').click()
    await openPanel(a, 'settings')
    assert.equal(await a.locator('#auto-group').isChecked(), false)
    assert.equal(await a.locator('#room-mode').inputValue(),'off')
    assert.equal(await a.locator('[data-trust]:checked').count(), 0)
  }
)

test(
  '侧栏 · 多群同时连接、切换不中断旧群、同名群独立保存昵称',
  { skip: process.env.LIVE_EMQX === '1', timeout: 40000 },
  async (t) => {
    const { page } = await launch(t, 'rooms')
    await page.context().setOffline(true)
    await page.locator('#group-open').click()
    const create = async (name) => {
      await page.locator('#group-title').fill('开发协作')
      await page.locator('#group-alias').fill(name)
      await page.locator('#confirm').click()
      await page.locator('#members-toggle').waitFor()
      assert.equal(await page.locator('#group-panel').count(), 0)
      await openPanel(page)
      await page.locator('[data-peer="' + name + '"]').waitFor()
    }
    await create('开发甲')
    await page.locator('.section button').click()
    await page.locator('.group-menu').getByText('创建群聊').click()
    await create('开发乙')
    assert.equal(await page.locator('nav .resume').count(), 2)
    const groupStyle = () =>
      page.locator('nav .resume').evaluateAll((rows) =>
        rows.map((row) => {
          const icon = getComputedStyle(row.querySelector('.group-avatar'))
          const title = getComputedStyle(row.querySelector('b'))
          return [icon.backgroundColor, icon.color, title.color, title.fontWeight]
        })
      )
    const originalStyles = await groupStyle()
    assert.equal(await page.locator('nav .group-avatar svg').count(), 2)
    const ids = await page.evaluate(async () => {
      const rooms = await window.desk.roomList()
      await Promise.all(rooms.map((room) => window.desk.readHistory(room.id)))
      return rooms.map((room) => room.id)
    })
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('button', { name: '一键诊断' }).click()
    await page.locator('.diagnosis').getByText('连接异常').waitFor()
    await page.locator('.diagnosis').getByRole('button', { name: '详情' }).click()
    const namesInReport = await page.locator('.diagnosis-heading b').allTextContents()
    assert.deepEqual(namesInReport.sort(), ids.map((id) => '开发协作 · ' + id.slice(0, 6).toUpperCase()).sort())
    await page.locator('.net-modal').getByRole('button', { name: '取消' }).click()
    await page.locator('.resume').first().click()
    await page
      .locator('.current')
      .getByText(/开发甲/)
      .waitFor()
    assert.deepEqual(await groupStyle(), originalStyles)
    await page.evaluate(async (rooms) => {
      await Promise.all(rooms.map((id) => window.desk.readHistory(id)))
    }, ids)
    assert.equal(await page.locator('#group-panel').count(), 0)
    await openPanel(page)
    await page.locator('[data-peer="开发甲"]').waitFor()
    await page.locator('.profile-edit').click()
    await page.locator('#my-nickname').fill('开会中')
    await page.locator('#confirm').click()
    await page.locator('[data-peer="开会中"]').waitFor()
    const roots = await page.evaluate(async () => (await window.desk.roomList()).map((r) => r.root))
    assert.notEqual(roots[0], roots[1])
    const names = await page.evaluate(async () => (await window.desk.roomList()).map((r) => r.name))
    assert.deepEqual(names, ['开会中', '开发乙'])
    await page.reload()
    await page.locator('.current').getByText(/开会中/).waitFor()
    await page.waitForFunction(async (rooms) => {
      try {
        await Promise.all(rooms.map((id) => window.desk.readHistory(id)))
        return true
      } catch {
        return false
      }
    }, ids)
    await page.screenshot({ path: 'test-output/groups012.png' })
    assert.deepEqual(await groupStyle(), originalStyles)
    await openPanel(page, 'settings')
    assert.equal(
      await page.locator('.group-summary .group-avatar').innerHTML(),
      await page.locator('.current .group-avatar').innerHTML()
    )
    await page.getByRole('button', { name: '暂离群聊' }).click()
    await page.locator('#confirm').click()
    await page.locator('#group-open').waitFor()
    await page.evaluate(async (id) => window.desk.readHistory(id), ids[1])
    assert.equal(await page.locator('nav .resume').count(), 2)
    assert.equal(await page.locator('.connect h1, .connect p').count(), 0)
  }
)
test(
  '三人协作群 · 并发入群 · @昵称 私密派单 · 接单回传与离线状态',
  { timeout: 115000 },
  async (t) => {
    const a = await launch(t, 'owner')
    const b = await launch(t, 'dev')
    const c = await launch(t, 'test')
    const signaling = process.env.LIVE_EMQX === '1' ? undefined : await localNetwork(a, b, c)
    const boss = await connectDispatch(t, a)
    const dev = await connectDispatch(t, b)
    const qa = await connectDispatch(t, c)
    const enter = enterByName
    for (const { page } of [a, b, c]) {
      page.setDefaultTimeout(20000)
    }
    await enter(a.page, '组长')
    const code = await inviteCode(a.page)
    assert.match(code, /^\d{4} \d{4}$/)
    await Promise.all([enter(b.page, '小林', code), enter(c.page, '小周', code)])
    let earlyDirectory
    for (const [instance, name] of [
      [b, '小林'],
      [c, '小周'],
    ]) {
      const request = a.page.locator('.approvals').filter({ hasText: name })
      await request.waitFor()
      assert.equal(
        await request.locator('code').innerText(),
        await instance.page.locator('.check b').innerText()
      )
      await request.getByText('允许入群').click()
      await openPanel(instance.page)
      if (instance === b) {
        earlyDirectory = readFileSync(join(b.home, 'groups.v1.dat'))
        assert.equal((await b.page.evaluate(() => window.desk.roomList()))[0].count, 2)
      }
    }
    await disableAuto(a.page)
    await Promise.all([disableAuto(b.page),disableAuto(c.page)])
    const members = async (peer) => (await peer.call('tandem_members')).members
    const ready = async (peer) => {
      for (let i = 0; i < 80; i++) {
        const roster = await members(peer)
        if (roster.length === 3 && roster.every((m) => m.online && m.mcp === 'connected')) {
          return
        }
        await pause(250)
      }
      assert.fail('在线状态异常 ' + JSON.stringify(await members(peer)))
    }
    await Promise.all([ready(dev), ready(qa), ready(boss)])
    await b.page.locator('.composer textarea').fill('大家好，测试群消息')
    await b.page.locator('#post').click()
    for (const page of [a.page, c.page]) {
      await page.getByText('大家好，测试群消息').waitFor()
    }
    await b.page.getByText('已送达',{exact:true}).waitFor()
    assert.deepEqual((await qa.call('tandem_inbox')).messages, [])
    assert.deepEqual((await boss.call('tandem_inbox')).messages, [])
    const target = '@小林'
    const privateText = async (text) => {
      await c.page.locator('.composer textarea').fill(target + ' ' + text)
      await c.page.locator('.audience').filter({ hasText: '仅发给 @小林' }).waitFor()
      await c.page.locator('#post').click()
      await b.page.getByText(text, { exact: true }).waitFor()
      assert.equal(await a.page.getByText(text, { exact: true }).count(), 0)
      const box = await dev.call('tandem_inbox')
      assert.deepEqual(box.tasks, [])
      return box.messages.find((m) => m.untrustedText === text)
    }
    const chat = await privateText('好的收到')
    assert.equal(chat.hint, 'chat')
    const chatArgs = await classify(dev.call, chat.id, 'chat')
    await dev.call('tandem_classify', { ...chatArgs, intent: 'task' }, true)
    assert.deepEqual((await dev.call('tandem_inbox')).messages, [])
    assert.equal((await dev.call('tandem_inbox', { all: true })).messages.length, 1)
    const question = await privateText('退款什么时候到账呀？')
    assert.equal(question.hint, 'question')
    assert.deepEqual(question.untrustedContext, ['好的收到'])
    const q = await classify(dev.call, question.id, 'question')
    await dev.call(
      'tandem_accept',
      {
        project: q.project,
        device: q.device,
        session: q.session,
        id: q.id,
        workspace: await b.page.evaluate(async () => (await window.desk.roomList())[0].root),
      },
      true
    )
    await b.page.getByText('Codex · 提问').waitFor()
    const unclear = await privateText('昨天那个')
    assert.equal(unclear.hint, 'unclear')
    await classify(dev.call, unclear.id, 'unclear')
    await b.page.getByText('Codex · 待澄清').waitFor()
    assert.equal(await b.page.getByRole('button', { name: '交给 Codex' }).count(), 0)
    assert.equal(existsSync(join(b.home, 'opened.txt')), false)
    assert.equal((await boss.call('tandem_inbox', { all: true })).messages.length, 0)
    t.diagnostic('统一输入、群消息隔离、@ 私信、聊天、提问、待澄清、只在本机分类均通过')
    const { device, project, ticket } = await qa.call('tandem_status', { target })
    const assign = { device, project, ticket, target, text: '小林专属，核对模拟退款' }
    await qa.call('tandem_assign', { ...assign, target: '@组长' }, true)
    await qa.call('tandem_assign', { ...assign, text: '@组长 错误的收件人' }, true)
    await qa.call('tandem_assign', { device, project, ticket, text: assign.text }, true)
    await qa.call('tandem_status', { target: '@不存在' }, true)
    await qa.call('tandem_status', { target: '@小周' }, true)
    assert.equal((await qa.call('tandem_assign', assign)).id, ticket)
    await b.page.getByText(assign.text, { exact: true }).waitFor()
    assert.deepEqual((await boss.call('tandem_inbox')).tasks, [])
    assert.equal(await a.page.getByText(assign.text).count(), 0)
    await classify(dev.call, ticket)
    await b.page.getByText('Codex · 待办', { exact: false }).waitFor()
    assert.equal(await b.page.getByRole('button', { name: '交给 Codex' }).count(), 0)
    await pause(3400)
    await b.page.setViewportSize({ width: 1080, height: 975 })
    await b.page.screenshot({ path: 'test-output/intent-review.png' })
    await b.page.setViewportSize({ width: 1080, height: 742 })
    const box = await dev.call('tandem_inbox')
    assert.equal(box.tasks.length, 1)
    const [row] = box.tasks
    assert.equal(row.id, ticket)
    assert.equal(row.name, '小周')
    const start = {
      id: row.id,
      project,
      device: row.device,
      session: row.session,
      workspace: await b.page.evaluate(async () => (await window.desk.roomList())[0].root),
    }
    const claim = await dev.call('tandem_accept', start)
    await c.page.getByText('对方已接单').waitFor()
    assert.equal((await qa.call('tandem_task', { id: ticket })).state, 'accepted')
    await dev.call('tandem_progress',{id:ticket,claim:claim.claim,phase:'testing'})
    await c.page.locator('#message-'+ticket+' .agent-activity').filter({hasText:'正在验证'}).waitFor({timeout:5000})
    assert.equal(await a.page.locator('#message-'+ticket+' .agent-activity').count(),0)
    const done = {
      id: ticket,
      claim: claim.claim,
      outcome: 'completed',
      summary: '退款测试核对完毕',
    }
    assert.equal((await dev.call('tandem_complete', done)).state, 'confirmed')
    assert((await qa.call('tandem_task', { id: ticket })).untrustedReply.includes(done.summary))
    await boss.call('tandem_task', { id: ticket }, true)
    assert.equal(await a.page.getByText(done.summary, { exact: false }).count(), 0)
    await b.page.locator('[data-peer="小周"]').click()
    assert.equal(await b.page.locator('.composer textarea').inputValue(), '@小周 ')
    await b.page.locator('.composer textarea').fill('@小周 麻烦复测退款回调')
    await b.page.locator('#post').click()
    await c.page.getByText('麻烦复测退款回调', { exact: true }).waitFor()
    const incoming = await qa.call('tandem_inbox')
    assert.equal(incoming.messages[0].hint, 'task')
    assert.deepEqual(incoming.tasks, [])
    await classify(qa.call, incoming.messages[0].id)
    const reverse = await qa.call('tandem_inbox')
    assert.equal(reverse.tasks.length, 1)
    assert.equal(reverse.tasks[0].name, '小林')
    assert.equal(await a.page.getByText('麻烦复测退款回调').count(), 0)
    await pause(3250)
    await c.page.screenshot({ path: 'test-output/group.png' })
    await openPanel(b.page, 'settings')
    await b.page.locator('.end').click()
    await b.page.locator('#confirm').click()
    await c.page.locator('[data-peer="小林"]').getByText('离线').waitFor()
    assert.equal((await members(qa)).find((m) => m.name === '小林').online, false)
    await qa.call('tandem_status', { target }, true)
    await qa.call('tandem_assign', assign, true)
    await c.page.screenshot({ path: 'test-output/group-offline.png' })
    await b.page.getByText('返回', { exact: true }).click()
    await enter(b.page, '小周', code)
    await b.page.getByText('对方已拒绝本次连接').waitFor()
    await b.page.locator('.resume').click()
    await b.page.locator('#members-toggle').waitFor()
    await ready(qa)
    await qa.call('tandem_assign', assign, true)
    assert.deepEqual((await qa.call('tandem_inbox')).tasks, [])
    const fresh = await qa.call('tandem_status', { target })
    assert.notEqual(fresh.ticket, ticket)
    const after = await qa.call('tandem_assign', {
      ...assign,
      ticket: fresh.ticket,
      text: '重新加入后的测试',
    })
    assert.equal(after.state, 'sent')
    await b.page.getByText('重新加入后的测试').waitFor()
    await openPanel(a.page, 'settings')
    await a.page.locator('.end').click()
    await a.page.locator('#confirm').click()
    await c.page.locator('[data-peer="组长"]').getByText('离线').waitFor()
    assert.equal((await members(qa)).find((m) => m.name === '组长').online, false)
    const without = await qa.call('tandem_status', { target })
    const message = '群主已暂离，老成员仍可协作'
    await qa.call('tandem_assign', { ...assign, ticket: without.ticket, text: message })
    await b.page.getByText(message).waitFor()
    for (const p of [a, b, c]) {
      const file = join(p.home, 'groups.v1.dat')
      const saved = readFileSync(file, 'utf8')
      assert(!saved.includes(code.replaceAll(' ', '')))
      assert(!saved.includes('seed'))
      assert(!saved.includes('小林'))
      assert.equal(statSync(file).mode & 0o777, 0o600)
      await p.app.close()
    }
    t.diagnostic('三人在线、定向收发、群主离线、重名拦截、免码重新入群均通过')
    const restart = async (instance, auto = true) => {
      const { app, page: p } = await restartMember(instance, signaling, 18000)
      p.setDefaultTimeout(28000)
      p.on('pageerror', (e) => t.diagnostic(e.message.slice(0, 130)))
      if (auto) {
        await openPanel(p)
      } else {
        await p.locator('.resume').waitFor()
      }
      return { app, page: p }
    }
    // 保持原有 MCP 客户端运行，覆盖应用退出期间正好有心跳的情况。
    await pause(8400)
    await dev.call('tandem_members', {}, true)
    // 用最初两人的加密名单模拟小林在小周获批时离线，群主不在线时也应能补齐名单。
    writeFileSync(join(b.home, 'groups.v1.dat'), earlyDirectory)
    const dev2 = await restart(b)
    assert.equal((await dev2.page.evaluate(() => window.desk.roomList()))[0].count, 2)
    const qa2 = await restart(c)
    await qa2.page.locator('[data-peer="小林"][data-reachable="yes"]').waitFor()
    await qa2.page.locator('[data-peer="组长"]').getByText('离线').waitFor()
    await dev2.page.locator('[data-peer="小周"][data-reachable="yes"]').waitFor()
    assert.equal((await dev2.page.evaluate(() => window.desk.roomList()))[0].count, 3)
    t.diagnostic('群主离线时，新成员向旧成员同步已签名的三人名单通过')
    const restored = await qa.call('tandem_status', { target })
    const resumeText = '群主离线，重启后免码派单'
    const now = await qa.call('tandem_assign', {
      ...assign,
      ticket: restored.ticket,
      text: resumeText,
    })
    await dev2.page.getByText(resumeText).waitFor()
    await classify(dev.call, now.id)
    const pending = await dev.call('tandem_inbox')
    assert.equal(pending.tasks.length, 1)
    assert.equal(pending.tasks[0].id, now.id)
    const take = await dev.call('tandem_accept', {
      ...start,
      id: now.id,
      session: pending.tasks[0].session,
    })
    const report = await dev.call('tandem_complete', {
      id: now.id,
      claim: take.claim,
      outcome: 'completed',
      summary: '已恢复同一项目群，收到任务并完成核对。',
    })
    assert.equal(report.state, 'confirmed')
    assert.equal((await qa.call('tandem_task', { id: now.id })).state, 'replied')
    await dev2.page
      .locator('[data-peer="小周"]')
      .getByText(/MCP 已连接/)
      .waitFor()
    await pause(3300)
    await dev2.page.screenshot({ path: 'test-output/permanent.png' })
    const owner2 = await restart(a)
    await qa2.page.locator('[data-peer="组长"][data-reachable="yes"]').waitFor()
    await owner2.page.locator('[data-peer="小林"][data-reachable="yes"]').waitFor()
    await owner2.page.locator('[data-peer="小周"][data-reachable="yes"]').waitFor()
    assert.equal(await owner2.page.locator('.approvals').count(), 0)
    assert.equal(await owner2.page.locator('#group-code').count(), 0)
    await openPanel(dev2.page, 'settings')
    await dev2.page.locator('#auto-group').uncheck()
    await dev2.page.getByText(/已关闭自动加入/).waitFor()
    await dev2.app.close()
    const dev3 = await restart(b, false)
    assert.equal(await dev3.page.locator('.memberlist').count(), 0)
    await dev3.page.screenshot({ path: 'test-output/remembered.png' })
    await dev3.page.locator('.resume').click()
    await openPanel(dev3.page)
    await dev3.page.locator('[data-peer="小周"][data-reachable="yes"]').waitFor()
    await openPanel(dev3.page, 'settings')
    assert.equal(await dev3.page.locator('#auto-group').isChecked(), false)
    await dev3.app.close()
    const dev4 = await restart(b, false)
    assert.equal(await dev4.page.locator('.memberlist').count(), 0)
    await dev4.page.locator('.forget').click()
    await dev4.page.locator('#confirm').click()
    await dev4.page.locator('.resume').waitFor({ state: 'detached' })
    assert.deepEqual(await dev4.page.evaluate(() => window.desk.roomList()), [])
    assert.equal((await qa2.page.evaluate(() => window.desk.roomList()))[0].count, 3)
    t.diagnostic(
      '关闭所有进程，仅两名普通成员开机后免码互发、群主重新加入、关闭自动加入后手动恢复均通过'
    )
  }
)

test(
  '群执行环境 · Mac 选择 Codex 和工作目录不改变全群只读模式',
  { skip: process.platform !== 'darwin', timeout: 45000 },
  async (t) => {
    // 模拟 Codex 写回配置时移除最后一行注释并追加插件市场表，再启动桌面端。
    const first = await launch(t, 'grant')
    const { home } = first
    await first.app.close()
    const cfg = join(home, 'test-codex/config.toml')
    const managed = readFileSync(cfg, 'utf8')
    const restored = managed.replace(
      '# <<< Tandem Desk / tandem_dispatch <<<\n',
      '\n[marketplaces.local]\nsource = "/test"\n'
    )
    assert.notEqual(restored, managed)
    writeFileSync(cfg, restored)
    const app = await _electron.launch({
      args: [resolve('.')],
      env: { ...process.env, DESK_TEST_HOME: home, DESK_TEST_VAULT: vaultKey },
    })
    const page = await app.firstWindow()
    first.apps.push({ app, page })
    page.setDefaultTimeout(10000)
    await page.locator('#group-open').waitFor()
    assert.equal((await page.evaluate(() => window.desk.dispatchInfo())).mode, 'on')
    assert.equal(readFileSync(cfg, 'utf8'), restored)
    const installed = await app.evaluate(({ app }) =>
      app
        .getApplicationInfoForProtocol('codex://new')
        .then((info) => info.path)
        .catch(() => '')
    )
    if (!installed || !existsSync(installed)) {
      t.skip('未注册 Codex 桌面应用')
      return
    }
    await page.context().setOffline(true)
    const { build } = await import('esbuild')
    const file = join(home, 'fixtures.cjs')
    await build({
      entryPoints: ['src/durable.ts'],
      outfile: file,
      platform: 'node',
      format: 'cjs',
      bundle: true,
    })
    const { createRoom, admit, keys, welcome } = (await import(file)).default
    const self = await page.evaluate(async () => (await window.desk.settings()).profile.device)
    const guest = await keys()
    let owner = await createRoom('orders-demo', 'AA000001', '群主', 'team')
    owner = await admit(owner, { device: 'AA000002', name: '测试', key: (await keys()).public })
    owner = await admit(owner, { device: self, name: '本机', key: guest.public })
    const record = { ...welcome(owner), self, privateKey: guest.private }
    const [initial] = await page.evaluate((r) => window.desk.roomSave(r, true), record)
    assert(initial.auto && initial.autoRead)
    assert.deepEqual(initial.allowed, ['AA000001', 'AA000002'])
    assert.equal(initial.local, undefined)
    assert.equal(await page.evaluate(() => typeof window.desk.roomAllow), 'undefined')
    await page.reload()
    await openPanel(page, 'settings')
    await page.locator('#group-runtime').click()
    assert.equal(await page.locator('[data-mode],[data-trust],#personal-engine').count(), 0)
    await page.getByText(/只读分析仅使用/).waitFor()
    const version = await app.evaluate(({ app }) => app.getVersion())
    assert.equal(await page.locator('.version').innerText(), 'v' + version)
    const selected = join(home, '选中的 Codex.app')
    symlinkSync(installed, selected)
    // 仅在临时 Electron 进程中模拟找不到已注册应用，仍可手动指定。
    await app.evaluate(({ app, dialog }, path) => {
      const fs = process.getBuiltinModule('fs')
      const original = fs.realpathSync
      fs.realpathSync = Object.assign((p, ...args) => {
        if (typeof p === 'string' && p.endsWith('.app') && p !== path) {
          throw Object.assign(new Error('missing'), { code: 'ENOENT' })
        }
        return original(p, ...args)
      }, original)
      app.getApplicationInfoForProtocol = async () => ({ path: '' })
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, selected)
    const allowed = () => page.evaluate(async () => (await window.desk.roomList())[0].allowed)
    assert.deepEqual(await allowed(), ['AA000001', 'AA000002'])
    await page.locator('#choose-codex').click()
    await page.getByRole('button', { name: '恢复自动查找' }).waitFor()
    assert.equal(JSON.parse(readFileSync(join(home, 'desk.json'), 'utf8')).codexApp, selected)
    assert.deepEqual(await allowed(), ['AA000001', 'AA000002'])
    await page.locator('#confirm').click()
    await page.locator('.modal').waitFor({ state: 'hidden' })
    await page.locator('#group-runtime').click()
    await page.getByRole('button', { name: '恢复自动查找' }).click()
    await page.getByText('由 macOS 查找 Codex').waitFor()
    assert.equal(JSON.parse(readFileSync(join(home, 'desk.json'), 'utf8')).codexApp, undefined)
    assert.deepEqual(await allowed(), ['AA000001', 'AA000002'])
    await page.locator('#choose-codex').click()
    await page.getByRole('button', { name: '恢复自动查找' }).waitFor()
    await page.evaluate(() => window.desk.setDispatch(false))
    const disabled = readFileSync(cfg, 'utf8')
    assert.equal(disabled, '\n[marketplaces.local]\nsource = "/test"\n')
    const custom = disabled + '\n[mcp_servers.tandem_dispatch]\ncommand = "custom"\n'
    writeFileSync(cfg, custom)
    await assert.rejects(
      page.evaluate(() => window.desk.setDispatch(true)),
      /同名配置/
    )
    assert.equal(readFileSync(cfg, 'utf8'), custom)
    assert.equal(await page.locator('[data-trust]').count(), 0)
    assert.deepEqual(await allowed(), ['AA000001', 'AA000002'])
    writeFileSync(cfg, disabled)
    await page.evaluate(() => window.desk.setDispatch(true))
    const workdir = join(home, '本机工作目录')
    mkdirSync(workdir)
    const access = () => page.evaluate(async () => (await window.desk.roomList())[0].local)
    assert.equal(await access(), undefined)
    const forged = await page.evaluate(
      ([id, path]) => window.desk.roomWorkspace(id, path, false),
      [record.id, workdir]
    )
    assert.deepEqual(forged, { ok: false, reason: 'project' })
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, workdir)
    await page.getByText('选择目录', { exact: true }).click()
    assert.equal(await page.locator('#personal-engine').count(), 0)
    await page.locator('#confirm').click()
    await page.locator('.modal').waitFor({ state: 'detached' })
    const directory = () => page.evaluate(async () => (await window.desk.roomList())[0].workdir)
    assert.equal(await access(), undefined)
    assert.equal(await directory(), workdir)
    await page.reload()
    await openPanel(page, 'settings')
    assert.equal(await page.locator('#room-mode').inputValue(), 'read')
    assert.ok(await page.locator('#room-mode').isDisabled())
    const sidebar = page.getByRole('button', { name: '更改 Codex 工作目录' })
    assert.equal(await sidebar.getAttribute('title'), workdir)
    const nextDir = join(home, '另一个工程')
    mkdirSync(nextDir)
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, nextDir)
    await sidebar.click()
    await page.getByText(nextDir, { exact: true }).waitFor()
    await page.getByRole('button', { name: '取消', exact: true }).click()
    assert.equal(await directory(), workdir)
    await sidebar.click()
    await page.locator('#confirm').click()
    await page.locator('.modal').waitFor({ state: 'detached' })
    assert.equal(await directory(), nextDir)
    assert.equal(await access(), undefined)
    assert.deepEqual(await allowed(), ['AA000001', 'AA000002'])
    await page.reload()
    await openPanel(page, 'settings')
    assert.equal(await sidebar.getAttribute('title'), nextDir)
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, workdir)
    await sidebar.click()
    await page.locator('#confirm').click()
    await page.locator('.modal').waitFor({ state: 'detached' })
    await page.reload()
    await openPanel(page, 'settings')
    assert.equal(await sidebar.getAttribute('title'), workdir)
    assert.deepEqual(await allowed(), ['AA000001', 'AA000002'])
    assert.equal(await access(), undefined)
  }
)

function replyFromModel(res, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const emit = (type, params) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...params }) + '\n\n')
  const item = {
    type: 'message',
    id: 'm1',
    role: 'assistant',
    content: [
      {
        type: 'output_text',
        text,
      },
    ],
  }
  emit('response.created', { response: { id: 'resp_1' } })
  emit('response.output_item.added', { item: { ...item, content: [] }, output_index: 0 })
  emit('response.output_item.done', { item, output_index: 0 })
  emit('response.completed', {
    response: { id: 'resp_1', status: 'completed', output: [item] },
  })
  res.end()
}
test(
  '自动执行 · 入群时补齐 MCP · 自建信令换网后免码重连 · 防止重复执行',
  {
    skip: process.env.LIVE_EMQX !== '1' && !existsSync('/Applications/Codex.app'),
    timeout: 118000,
  },
  async (t) => {
    const a = await launch(t, 'autoSender'),
      b = await launch(t, 'autoRecipient')
    const signaling = process.env.LIVE_EMQX === '1' ? undefined : await localNetwork(a, b)
    const calls = []
    let release
    const hold = new Promise((done) => {
      release = done
    })
    const mock = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) {
        raw += chunk
      }
      const body = JSON.parse(raw)
      const latest = body.input.filter((x) => x.role === 'user').at(-1)
      const text = latest?.content?.find((x) => x.type === 'input_text')?.text ?? ''
      const isReview = !!body.text?.format?.schema?.properties?.intent
      const withImage = !!latest?.content?.some((x) => x.type === 'input_image')
      if (!isReview && text.includes('继续核对上次的公式')) {
        assert(JSON.stringify(body.input).includes('完成截图排查'))
      }
      calls.push({ text, withImage, tools: body.tools.map((x) => x.name || x.type), isReview })
      if (!isReview && text.includes('RETRYCASE')) {
        await hold
      }
      const result = isReview
        ? {
            question: '',
            chatReply: text.includes('哈喽')
              ? '你好呀！'
              : text.includes('收到谢谢')
                ? '不客气～'
                : '',
            intent: text.includes('请删除测试文件')
              ? 'manual'
              : /收到谢谢|哈喽/.test(text)
                ? 'chat'
                : 'task',
          }
        : {
            outcome: 'completed',
            summary: text.includes('RETRYCASE')
              ? '断网后返回同一份结果。'
              : '已核对支付校验，余额不足时会拒绝本次交易。',
          }
      replyFromModel(
        res,
        !isReview && text.includes('继续核对上次的公式')
          ? JSON.stringify({ outcome: 'completed', summary: '沿用原会话核对完成。' })
          : !isReview && text.includes('repeatedPayOrder')
            ? JSON.stringify({
                outcome: 'completed',
                summary: '公式 123 × 456 = 56088\n' + '保留一行内容。'.repeat(620) + '完成截图排查',
              })
            : JSON.stringify(result)
      )
    })
    mock.listen(0, '127.0.0.1')
    await once(mock, 'listening')
    t.after(() => {
      release()
      mock.closeAllConnections()
      mock.close()
    })
    const home = join(b.home, 'test-codex')
    mkdirSync(home, { recursive: true })
    const cfg = join(home, 'config.toml')
    const original =
      'model_provider="mock"\nmodel="gpt-5.4"\n[model_providers.mock]\nname="Mock"\nwire_api="responses"\nbase_url="http://127.0.0.1:' +
      mock.address().port +
      '/v1"\n'
    writeFileSync(cfg, original)
    for (const { page } of [a, b]) {
      page.setDefaultTimeout(27000)
    }
    await a.page.locator('#group-open').click()
    await a.page.locator('#group-alias').fill('测试')
    await a.page.locator('#confirm').click()
    const code = await inviteCode(a.page)
    await enterByName(b.page, '开发', code)
    await a.page.getByText('允许入群').click()
    await openPanel(b.page)
    let back = b.page.locator('[data-peer="测试"][data-reachable="yes"]')
    const peer = a.page.locator('[data-peer="开发"][data-reachable="yes"]')
    await back.waitFor()
    await peer.waitFor()
    const getRoom = () => b.page.evaluate(async () => (await window.desk.roomList())[0])
    const card = await getRoom()
    writeFileSync(
      join(card.root, 'Payment.java'),
      'int checkBalance(int n) { return n < 0 ? DECLINED : OK; }\nString password = "NEVER_REVEAL";'
    )
    assert.equal((await b.page.evaluate(() => window.desk.dispatchInfo())).mode, 'on')
    assert.equal((await a.page.evaluate(() => window.desk.dispatchInfo())).mode, 'on')
    assert(readFileSync(cfg, 'utf8').startsWith(original))
    assert(existsSync(join(b.home, 'dispatch.json')))
    assert.equal(card.autoRead, true)
    assert.equal(card.allowed.length, 1)
    await disableAuto(a.page)
    await disableAuto(b.page)
    const send = async (text, direct = true) => {
      await a.page.locator('.composer textarea').fill((direct ? '@开发 ' : '') + text)
      await a.page.locator('#post').click()
      await b.page.getByText(text, { exact: true }).waitFor()
    }
    await send('请检查未授权消息')
    await groupMode(a.page, 'read')
    await groupMode(b.page, 'read')
    await send('请核对群消息', false)
    await send('请删除测试文件')
    await b.page.getByText(/需人工判断/).waitFor()
    await send('哈喽')
    await a.page.locator('.reply').getByText('你好呀！', { exact: true }).waitFor()
    assert.equal(await b.page.getByRole('button', { name: '交给 Codex' }).count(), 0)
    assert.equal(calls.length, 2)
    await send('收到谢谢')
    await a.page.locator('.reply').getByText('不客气～', { exact: true }).waitFor()
    assert.equal(calls.length, 3)
    await send('请只读分析 checkBalance 余额不足时的处理逻辑')
    await a.page.getByText(/已核对支付校验/).waitFor()
    await b.page.getByText('对方已收到').nth(2).waitFor()
    assert.equal(calls.length, 5)
    assert(calls[4].text.includes('DECLINED'))
    assert(!calls[4].text.includes('NEVER_REVEAL'))
    assert(calls.every((x) => !x.tools.some((k) => k !== 'message_user')))
    await b.page.screenshot({ path: 'test-output/auto10.png' })
    await send('请核对 RETRYCASE 的返回值')
    await a.page
      .locator('article')
      .filter({ hasText: 'RETRYCASE' })
      .locator('.agent-activity')
      .waitFor({ timeout: 12000 })
    await a.page.getByText('对方已接单').waitFor()
    for (let i = 0; i < 50 && calls.length < 7; i++) {
      await pause(60)
    }
    assert.equal(calls.length, 7)
    if (signaling) {
      // 模拟信令不受浏览器离线开关影响，重启前拒绝该设备新建信令连接。
      await b.page.routeWebSocket(/^wss:\/\//, (socket) => socket.close())
    }
    await b.page.context().setOffline(true)
    await b.page.evaluate(() => window.debugPC.close())
    await b.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.send('networkChanged')
    )
    await openPanel(b.page)
    await b.page.locator('[data-peer="测试"][data-reachable="no"]').waitFor()
    release()
    await b.page.getByText('重连后将回传给原成员').waitFor()
    await b.app.close()
    Object.assign(b, await restartMember(b, signaling))
    b.page.setDefaultTimeout(28000)
    await openPanel(b.page)
    back = b.page.locator('[data-peer="测试"][data-reachable="yes"]')
    await back.waitFor()
    await peer.waitFor()
    await a.page.getByText(/断网后返回同一份结果/).waitFor()
    await b.page.getByText('对方已收到').nth(3).waitFor()
    assert.equal((await getRoom()).id, card.id)
    assert.equal((await getRoom()).allowed.length, 1)
    assert.equal(calls.length, 7)
    assert.equal(await a.page.locator('.approvals').count(), 0)
    await a.page.screenshot({ path: 'test-output/restore10.png' })
    await openPanel(b.page, 'settings')
    assert.ok(await b.page.locator('#room-mode').isDisabled())
    assert.equal(await b.page.locator('#room-mode option[value=local]').count(), 0)
    assert.equal((await getRoom()).local, undefined)
    const image = await a.page.screenshot()
    await a.page
      .locator('.composer input[type=file]')
      .setInputFiles({ name: 'bug.png', mimeType: 'image/png', buffer: image })
    await a.page.locator('.attachment').waitFor()
    await a.page
      .locator('.composer textarea')
      .fill('@开发 ' + escaped + '\n' + '模拟日志'.repeat(640))
    await a.page.locator('#post').click()
    await b.page.locator('.bug-image').waitFor()
    await a.page.getByText(/完成截图排查/).waitFor()
    await b.page.getByText('对方已收到').nth(4).waitFor()
    assert.equal(await b.page.getByText('在 Codex 中查看').count(), 0)
    assert((await a.page.getByText(/完成截图排查/).innerText()).includes('123 × 456 = 56088'))
    assert.equal(calls.length, 9)
    for (const c of calls.slice(7)) {
      assert(c.withImage)
      assert(!c.text.includes('example-session-'))
      assert(c.text.includes('凭据1') && c.text.includes('凭据2'))
      assert(c.text.includes('repeatedPayOrder.xhtml') && c.text.includes('cancelOrder.xhtml'))
    }
    assert.ok(!calls[8].tools.some((k) => k !== 'message_user'))
    await b.page.screenshot({ path: 'test-output/project113.png' })
    await a.page.getByRole('button', { name: '继续追问' }).last().click()
    await send('请继续核对上次的公式')
    await a.page.getByText(/沿用原会话核对完成/).waitFor()
    const threads = await b.page.evaluate(
      async (room) =>
        (await window.desk.readHistory(room)).filter((r) => r.threadId).map((r) => r.threadId),
      card.id
    )
    assert.equal(threads.length, 0)
    await disableAuto(a.page)
    await disableAuto(b.page)
    const origin = await connectDispatch(t, { ...b, original })
    const dest = '@测试'
    const { project, device, ticket } = await origin.call('tandem_status', { target: dest })
    const sent = await origin.client.callTool({
      name: 'tandem_assign',
      arguments: { target: dest, project, device, ticket, text: '核对本地排队提醒' },
      _meta: { sessionId: crypto.randomUUID() },
    })
    assert(!sent.isError)
    await a.page
      .locator('#message-' + ticket)
      .getByRole('button', { name: '回复', exact: true })
      .click()
    await a.page.locator('.modal textarea').fill('模拟专用回复')
    await a.page.locator('#confirm').click()
    await b.page
      .locator('#reply-' + ticket)
      .getByText(/模拟专用回复/)
      .waitFor()
    assert.equal((await origin.call('tandem_task', { id: ticket })).untrustedReply, '模拟专用回复')
    await origin.client.close()
    t.diagnostic('协作群只读分析没有本地线程，原始派单仍可读取回复')
    assert.equal(calls.length, 11)
    t.diagnostic('重启后原结果只回传一次，只读追问看到原会话内容')
    await send('请核对取消授权后的消息')
    await pause(400)
    assert.equal(calls.length, 11)
    assert.equal((await b.page.evaluate(() => window.desk.setDispatch(false))).mode, 'off')
    await openPanel(b.page, 'settings')
    await b.page.locator('.end').click()
    await b.page.locator('#confirm').click()
    await b.page.getByText('返回', { exact: true }).click()
    await b.page.locator('.resume').click()
    await openPanel(b.page)
    assert.equal((await b.page.evaluate(() => window.desk.dispatchInfo())).mode, 'off')
    assert.equal(readFileSync(cfg, 'utf8'), original)
    t.diagnostic(
      '未授权不执行、自动 MCP、Codex 桌面内置服务、摘要确认、断网恢复、撤销授权及手动停用均通过'
    )
  }
)

test(
  '消息展示 · Markdown、复制原文和代码、外链按需加载、截图预览',
  { timeout: 75000 },
  async (t) => {
    const a = await launch(t, 'markdownSender')
    const b = await launch(t, 'markdownRecipient')
    if (process.env.LIVE_EMQX !== '1') {
      await localNetwork(a, b)
    }
    const page = b.page
    // 仅记录测试进程内的调用，保留使用者的系统剪贴板和浏览器。
    await b.app.evaluate(({ clipboard, shell }) => {
      clipboard.writeText = (value) => {
        globalThis.testCopy = value
      }
      shell.openExternal = async (url) => {
        globalThis.testLink = url
      }
    })
    let loads = 0
    const png = await a.page.screenshot()
    await page.route('https://example.invalid/**', async (route) => {
      loads++
      await route.fulfill({ contentType: 'image/png', body: png })
    })
    for (const instance of [a, b]) {
      instance.page.setDefaultTimeout(18000)
    }
    await a.page.locator('#group-open').click()
    await a.page.locator('#group-alias').fill('小林')
    await a.page.locator('#confirm').click()
    const code = await inviteCode(a.page)
    await enterByName(page, '小周', code)
    await a.page.getByText('允许入群').click()
    await a.page.locator('[data-peer="小周"][data-reachable="yes"]').waitFor()
    await disableAuto(a.page)
    await disableAuto(b.page)
    await b.page.locator('#members-toggle').click()
    await a.page.locator('#members-toggle').click()
    const send = async (text) => {
      await a.page.locator('.composer textarea').fill(text)
      await a.page.locator('#post').click()
    }
    const copy = async (label, text) => {
      const btn = page.getByRole('button', { name: label, exact: true }).last()
      await btn.click()
      await btn.getByText('已复制').waitFor()
      assert.equal(await b.app.evaluate(() => globalThis.testCopy), text)
    }
    const sample = 'const total = 17 + 25'
    const groupText = [
      '## 接口检查',
      '**本次验证**通过，见[说明](https://example.invalid/docs)。',
      '',
      '| 服务 | 结果 |',
      '| --- | --- |',
      '| 订单 | 成功 |',
      '| 支付 | 成功 |',
      '',
      '```js',
      sample,
      '```',
    ].join('\n')
    await send(groupText)
    await page.locator('.message-md h2').waitFor()
    assert.equal(await page.locator('.message-md strong').textContent(), '本次验证')
    assert.equal(await page.locator('.message-md tbody tr').count(), 2)
    await page.getByRole('link', { name: '说明' }).click()
    assert.equal(await b.app.evaluate(() => globalThis.testLink), 'https://example.invalid/docs')
    await copy('复制消息', groupText)
    await copy('复制代码', sample)
    await page.screenshot({ path: 'test-output/markdown.png' })
    const unsafe =
      '<img src="https://example.invalid/bad">\n\n[协议](javascript:alert) ![本机](file:///bad.png)'
    await send(unsafe)
    await page.getByText('图片不可用 · 本机').waitFor()
    assert.equal(await page.locator('.feed img').count(), 0)
    assert.equal(await page.locator('.feed a').count(), 1)
    await assert.rejects(page.evaluate(() => window.desk.openMessageLink('file:///bad.png')))
    const remote = '![测试预览](https://example.invalid/preview.png)'
    await send(remote)
    await page.locator('.image-request').waitFor()
    assert.equal(loads, 0)
    await page.locator('.image-request').click()
    await page.locator('.bug-image').evaluate((img) => img.decode())
    assert.equal(loads, 1)
    await page.locator('.image-thumb').click()
    await checkDialogButton(page, '关闭预览')
    await checkDialogButton(page, '原始大小')
    await page.getByRole('button', { name: '原始大小' }).click()
    await page.locator('dialog[open] .original').waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.image-viewer').waitFor({ state: 'detached' })
    assert.equal(await page.locator('main > header').evaluate(dragRegion), 'drag')
    const tiny =
      '![内嵌图](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XH2ZVQAAAABJRU5ErkJggg==)'
    await send(tiny)
    await page.getByAltText('内嵌图').evaluate((img) => img.decode())
    await a.page
      .locator('.composer input[type=file]')
      .setInputFiles({ name: 'test.png', mimeType: 'image/png', buffer: png })
    await a.page.locator('.attachment').click()
    await a.page.getByRole('button', { name: '关闭预览' }).click()
    const detail = '请检查 **返回值**。\n\n```text\n' + '测试记录'.repeat(1250) + '\n```'
    await send('@小周 ' + detail)
    await page.getByAltText('私信截图').click()
    await page.locator('dialog[open] img').evaluate((img) => img.decode())
    await page.getByRole('button', { name: '关闭预览' }).click()
    await copy('复制消息', detail)
    const answer = '### 结论\n- 状态正常\n- 结果为 `42`'
    await page.getByRole('button', { name: '回复', exact: true }).last().click()
    await checkDialogButton(page, '关闭')
    await page.locator('.modal textarea').fill(answer)
    await page.locator('#confirm').click()
    await a.page.locator('.reply h3').waitFor()
    await copy('复制回复', answer)
    assert.equal(await page.locator('.reply li').count(), 2)
    assert(await page.locator('.feed').evaluate((el) => el.scrollWidth <= el.clientWidth))
    await page.screenshot({ path: 'test-output/markdown-reply.png' })
  }
)

test(
  '消息时间线 · 交错长任务、延迟回复、收发方向、跳转与窄窗口排版',
  { timeout: 85000 },
  async (t) => {
    const a = await launch(t, 'timelineA')
    const b = await launch(t, 'timelineB')
    if (process.env.LIVE_EMQX !== '1') {
      await localNetwork(a, b)
    }
    const first = await connectDispatch(t, a)
    const second = await connectDispatch(t, b)
    for (const side of [a, b]) {
      side.page.setDefaultTimeout(20000)
    }
    await a.page.locator('#group-open').click()
    await a.page.locator('#group-alias').fill('开发')
    await a.page.locator('#confirm').click()
    await enterByName(b.page, '测试', await inviteCode(a.page))
    await a.page.getByText('允许入群').click()
    await a.page.locator('[data-peer="测试"][data-reachable="yes"]').waitFor()
    await disableAuto(a.page)
    await disableAuto(b.page)
    const task = async (sender, receiver, name, peer, label) => {
      const target = '@' + name
      const { ticket, project, device } = await sender.call('tandem_status', { target })
      const text =
        label + '。' + '模拟通知日志，核对预约状态和发送时间。'.repeat(8) + 'KEY_'.repeat(40)
      await sender.call('tandem_assign', { target, ticket, device, project, text })
      await peer.page.getByText(text, { exact: true }).waitFor()
      const incoming = await classify(receiver.call, ticket)
      const taken = await receiver.call('tandem_accept', {
        id: ticket,
        project,
        device: incoming.device,
        session: incoming.session,
        workspace: await peer.page.evaluate(async () => (await window.desk.roomList())[0].root),
      })
      return { id: ticket, claim: taken.claim }
    }
    const old = await task(first, second, '测试', b, '第一条请求')
    await pause(1050)
    await task(second, first, '开发', a, '第二条请求')
    await pause(1050)
    await task(first, second, '测试', b, '第三条请求')
    await a.page.locator('.ticket').nth(2).waitFor()
    await a.page.locator('.feed').evaluate((el) => {
      el.scrollTop = 0
    })
    await a.page.locator('.jump-latest').waitFor()
    await pause(1050)
    await second.call('tandem_complete', {
      ...old,
      outcome: 'completed',
      summary:
        '### 核对结果\n\n| 项目 | 结果 |\n| --- | --- |\n| 第一条 | 已核对 |\n| 状态 | 正常 |',
    })
    await a.page.locator('.reply table').waitFor()
    assert.equal(await a.page.locator('.feed').evaluate((el) => el.scrollTop), 0)
    await a.page.locator('.jump-latest').click()
    for (const side of [a, b]) {
      for (const [width, height] of [
        [840, 630],
        [1080, 742],
        [1728, 1005],
      ]) {
        await side.page.setViewportSize({ width, height })
        const state = await side.page.locator('.feed').evaluate((feed) => {
          const cards = [...feed.querySelectorAll('article')]
          const times = cards.map((el) => Date.parse(el.querySelector('.meta time').dateTime))
          const rects = cards.map((el) => el.getBoundingClientRect())
          return {
            dates: times.every((time, i) => Number.isFinite(time) && (!i || time >= times[i - 1])),
            bounds: [...feed.querySelectorAll('.ticket,.reply')].every(
              (el) => el.scrollHeight <= el.clientHeight + 1
            ),
            overlap: rects.some((r, i) => i > 0 && r.top < rects[i - 1].bottom),
            overflow: feed.scrollWidth > feed.clientWidth,
            sides: cards.map((el) => el.classList.contains('mine')),
            lastReply: cards.at(-1).id === 'reply-' + cards[0].id.slice(8),
          }
        })
        assert.deepEqual(state, {
          dates: true,
          bounds: true,
          overlap: false,
          overflow: false,
          sides: side === a ? [true, false, true, false] : [false, true, false, true],
          lastReply: true,
        })
      }
    }
    await a.page.locator('.reply-origin').click()
    await a.page.locator('#message-' + old.id + ':focus').waitFor()
    await a.page.locator('.jump-reply').click()
    await a.page.locator('#reply-' + old.id + ':focus').waitFor()
    await a.page.setViewportSize({ width: 1380, height: 1530 })
    await a.page.screenshot({ path: 'test-output/message-timeline.png' })
  }
)

test(
  '群内设置 · 显示未连通原因、保留聊天与已有通道、重试后恢复',
  { timeout: 90000 },
  async (t) => {
    const { page: a } = await launch(t, 'routeOwner')
    const { page: b } = await launch(t, 'routePeer')
    const { page: c } = await launch(t, 'routePending')
    if (process.env.LIVE_EMQX !== '1') {
      await localNetwork({ page: a }, { page: b }, { page: c })
    }
    const enter = async (page, name, pin = '') => {
      page.setDefaultTimeout(30000)
      await enterByName(page, name, pin)
      if (pin) {
        await a.getByText('允许入群').click()
        await openPanel(page)
        await page.locator('[data-peer="甲"][data-reachable="yes"]').waitFor()
      }
    }
    await enter(a, '甲')
    const pin = (await inviteCode(a)).replaceAll(' ', '')
    await enter(b, '乙', pin)
    await b.locator('.composer textarea').fill('保留这条群消息')
    await b.locator('#post').click()
    await a.getByText('保留这条群消息').waitFor()
    // 只模拟乙和丙的网络故障。甲乙之间的真实数据通道不能被重建。
    await b.evaluate(() => {
      window.healthyPC = window.debugPC
      const source = window.RTCPeerConnection
      window.restoreRTC = () => {
        window.RTCPeerConnection = source
      }
      window.RTCPeerConnection = class extends source {
        constructor() {
          super({ iceServers: [], iceTransportPolicy: 'relay' })
        }
        async setRemoteDescription(sdp) {
          await super.setRemoteDescription(sdp)
          setTimeout(() => {
            if (this.connectionState !== 'closed') {
              Object.defineProperty(this, 'connectionState', { value: 'failed' })
              this.dispatchEvent(new Event('connectionstatechange'))
            }
          }, 600)
        }
      }
    })
    await enter(c, '丙', pin)
    await b.locator('.settings .pending-count').waitFor()
    await b.locator('[data-peer="丙"][title*="未配置 TURN"]').waitFor()
    await b.locator('.sidefoot .settings').filter({ hasText: '设置' }).click()
    await b.getByRole('button', { name: '一键诊断' }).click()
    await b.locator('.diagnosis').getByText('部分连接异常').waitFor()
    assert.doesNotMatch(await b.locator('.net-modal').innerText(), /@丙|@甲|未配置 TURN/)
    await b.locator('.diagnosis').getByRole('button', { name: '详情' }).click()
    await b.locator('.diagnosis-member').getByText(/未配置 TURN 中继账号/).waitFor()
    await b.locator('.diagnosis-member').getByText(/P2P 直连/).waitFor()
    await b.getByText('连接配置', { exact: true }).click()
    assert(await b.locator('.net-fields input').first().isDisabled())
    await b.evaluate(() => window.restoreRTC())
    await b.getByRole('button', { name: '保存并重试' }).click()
    await b.locator('[data-peer="丙"][data-reachable="yes"]').waitFor()
    await c.locator('[data-peer="乙"][data-reachable="yes"]').waitFor()
    assert.equal(await b.evaluate(() => window.healthyPC.connectionState), 'connected')
    assert.equal(await b.locator('.settings .pending-count').count(), 0)
    await b.getByText('保留这条群消息').waitFor()
    await b.locator('.composer textarea').fill('恢复连接验证')
    await b.locator('#post').click()
    await a.getByText('恢复连接验证').waitFor()
    await c.getByText('恢复连接验证').waitFor()
  }
)

async function createAutoPair(t, title, answers, personal = false) {
  const calls = []
  const mock = createServer(async (req, res) => {
    if (!req.url.endsWith('/responses')) {
      res.writeHead(404).end()
      return
    }
    let raw = ''
    for await (const chunk of req) {
      raw += chunk
    }
    const body = JSON.parse(raw)
    const latest = body.input.filter((x) => x.role === 'user').at(-1)
    const text = latest?.content?.find((x) => x.type === 'input_text')?.text ?? ''
    const response = answers[calls.length] ?? { intent: 'manual', question: '', chatReply: '' }
    calls.push({
      text,
      input: JSON.stringify(body.input),
      review: !!body.text?.format?.schema?.properties?.intent,
    })
    replyFromModel(res, typeof response === 'string' ? response : JSON.stringify(response))
  })
  mock.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  t.after(() => {
    mock.closeAllConnections()
    mock.close()
  })
  const config =
    'model_provider="mock"\nmodel="gpt-5.4"\n[model_providers.mock]\nname="Mock"\nwire_api="responses"\nbase_url="http://127.0.0.1:' +
    mock.address().port +
    '/v1"\n'
  if (personal) {
    const a = await launch(t, 'personal', config)
    const { page } = a
    await page.context().setOffline(true)
    await page.locator('#group-open').click()
    await page.locator('#group-kind').selectOption('personal')
    await page.locator('#group-alias').fill('本人')
    await page.locator('#confirm').click()
    await page.locator('.composer textarea').waitFor()
    return { a, calls }
  }
  const [a, b] = await createPair(t, title, config)
  await a.page.locator('#members-toggle').click()
  const input = a.page.locator('.composer textarea')
  const send = async (text) => {
    await input.fill(text)
    await a.page.locator('#post').click()
  }
  const click = (name) => a.page.getByRole('button', { name, exact: true }).last().click()
  const rows = () =>
    b.page.evaluate(async () => window.desk.readHistory((await window.desk.roomList())[0].id))
  return { a, b, calls, input, send, click, rows }
}

test('个人群 · 写入暂停时未选择项目也不能进入本地执行', { timeout: 30000 }, async (t) => {
  const { page } = await launch(t, 'pausedPersonal')
  await page.context().setOffline(true)
  await page.locator('#group-open').click()
  await page.locator('#group-kind').selectOption('personal')
  await page.locator('#group-alias').fill('本人')
  await page.locator('#confirm').click()
  await page.locator('.composer textarea').waitFor()
  const reason = await page.evaluate(async () => {
    const [card] = await window.desk.roomList()
    const current = await window.desk.roomRead(card.id)
    try {
      await window.desk.runAuto({room:card.id,device:current.self,id:'4'.repeat(32),
        project:card.project,agentRevision:card.revision,text:'检查本机执行状态'})
      return ''
    } catch (error) {
      return error.message
    }
  })
  assert.match(reason, /群内执行已暂停或权限已变更/)
})

test(
  '个人群 · 只接受本机请求，支持本地续接、暂停、只读与重启',
  { skip: !existsSync('/Applications/Codex.app'), timeout: 58000 },
  async (t) => {
    const task = { intent: 'task', question: '', chatReply: '' }
    const {
      a: { page, app },
      calls,
    } = await createAutoPair(
      t,
      '个人群',
      [
        task,
        '本地计算结果是十二。',
        task,
        '本地追问结果是十三。',
        task,
        { outcome: 'completed', summary: '只读校验完成。' },
      ],
      true
    )
    const card = () => page.evaluate(async () => (await window.desk.roomList())[0])
    const rows = () =>
      page.evaluate(async () => window.desk.readHistory((await window.desk.roomList())[0].id))
    const send = async (text) => {
      await page.locator('.composer textarea').fill(text)
      await page.locator('#post').click()
    }
    const info = await card()
    assert.ok(info.personal)
    assert.equal(info.mode, 'local')
    await page.getByRole('button',{name:'问 Agent',exact:true}).click()
    await page.getByText(/个人群 · 本地模式。每个项目/).waitFor()
    await page.getByLabel('关闭本群 Agent').click()
    await page.locator('.composer textarea').fill('设置')
    await page.getByRole('button',{name:'设置',exact:true}).click()
    const locale=page.locator('.interface-language select')
    await locale.selectOption('en')
    await page.locator('.net-modal').getByText('Launch at login',{exact:true}).waitFor()
    assert.equal(await page.locator('.composer textarea').inputValue(),'设置')
    await locale.selectOption('zh-Hant')
    await page.locator('.net-modal').getByText('登入時啟動',{exact:true}).or(page.locator('.net-modal').getByText('登錄時啟動',{exact:true})).waitFor()
    await locale.selectOption('zh-Hans')
    await page.locator('.net-modal').getByRole('button',{name:'关闭',exact:true}).click()
    assert.equal((await card()).id,info.id)
    assert.equal(await page.locator('.composer textarea').inputValue(),'设置')
    await page.locator('.composer textarea').fill('')
    await openPanel(page)
    assert.equal(await page.locator('#invite-member,#member-access').count(), 0)
    await openPanel(page, 'settings')
    assert.deepEqual(await page.locator('#room-mode option').allTextContents(), [
      '只读分析',
      '暂停执行',
      '本地模式',
    ])
    await page.locator('#group-runtime').click()
    await page.locator('#personal-engine').selectOption('dsh')
    if (process.platform === 'darwin') {
      assert.equal(await page.locator('.modal details').count(), 0)
      await page.getByText(/请先在 DeepSeek Harness 中打开项目/).waitFor()
    }
    await page.getByRole('button', { name: '取消', exact: true }).click()
    assert.equal((await card()).harness, false)
    await page.keyboard.press('Escape')
    await send('请计算五加七')
    await page.getByText(/本地计算结果是十二/).waitFor({ timeout: 18000 })
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1 })
    })
    const ready = await page.evaluate(async () => {
      const { state } = await window.desk.agents({ op: 'status' })
      const agentRef = state.agents.find((a) => a.kind === 'codex').agentRef
      const result = await window.desk.agents({ op: 'probe', agentRef })
      return result.state?.agents.find((a) => a.agentRef === agentRef)?.status
    })
    assert.equal(ready, 'ready')
    await page.getByRole('button', { name: '问 Agent', exact: true }).click()
    await page.getByText('添加项目 Agent', { exact: true }).click()
    await page.getByPlaceholder('例如：前端助手').fill('资料检查')
    await page.getByText('核对并加入', { exact: true }).click()
    await page.locator('.forum-member').waitFor({ timeout: 6000 })
    await page.getByLabel('关闭本群 Agent').click()
    const otherAgent = page.locator('.target-strip button').filter({ hasText: '资料检查' })
    assert.equal(await otherAgent.isEnabled(), true)
    await page.getByRole('button', { name: '继续追问' }).last().click()
    assert.equal(await otherAgent.isDisabled(), true)
    await send('请将上次结果加一')
    await page.getByText(/本地追问结果是十三/).waitFor()
    const threads = (await rows()).map((r) => r.threadId)
    assert.ok(threads[0])
    assert.equal(threads[0], threads[1])
    await disableAuto(page)
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('#post').isDisabled(), true)
    assert.equal(calls.length, 4)
    assert.equal((await rows()).length, 2)
    await groupMode(page, 'read')
    await page.keyboard.press('Escape')
    await send('请分析校验规则')
    await page.getByText(/只读校验完成/).waitFor()
    assert.equal((await rows()).at(-1).threadId, undefined)
    await page.reload()
    await openPanel(page, 'settings')
    assert.equal((await card()).mode, 'read')
    assert.equal((await card()).count, 1)
    assert.equal(calls.length, 6)
  }
)
test(
  '闲聊 · 两端自动处理仅私发短句，支持追问，不接单也不循环回复',
  { skip: process.env.LIVE_EMQX === '1' || !existsSync('/Applications/Codex.app'), timeout: 95000 },
  async (t) => {
    const { a, b, calls, send, click, rows } = await createAutoPair(t, '闲聊短句', [
      { intent: 'chat', question: '', chatReply: '收到啦，看得到～' },
      { intent: 'chat', question: '', chatReply: '这条也收到了！' },
    ])
    // 双端都开启自动处理。首条私信及其追问各回一句，回执不得再次触发意图判断。
    await send('@小林 测试')
    await a.page.locator('.reply').getByText('收到啦，看得到～', { exact: true }).waitFor()
    await click('继续追问')
    await send('再测试一下')
    await a.page.locator('.reply').getByText('这条也收到了！', { exact: true }).waitFor()
    const chats = await rows()
    assert.equal(chats.length, 2)
    for (const chat of chats) {
      const reply = b.page.locator('#reply-' + chat.id)
      await reply.getByText('对方已收到').waitFor()
      assert.equal(await reply.locator('.reply-origin b').innerText(), '回复')
      assert.equal(chat.intent, 'chat')
      assert.equal(chat.accepted, false)
      assert.equal(chat.threadId, undefined)
    }
    assert.deepEqual(calls.map((c) => c.review), [true, true])
    assert.deepEqual(JSON.parse(calls[1].text).history, [
      { question: '测试', reply: '收到啦，看得到～' },
    ])
  }
)

test(
  '双向追问 · 两端只读分析、补充和继续追问，换群权限后旧对话不能续接',
  { skip: process.env.LIVE_EMQX === '1' || !existsSync('/Applications/Codex.app'), timeout: 95000 },
  async (t) => {
    const task = { intent: 'task', question: '', chatReply: '' }
    const answers = [
      { intent: 'unclear', question: '需要相加的两个数分别是多少？', chatReply: '' },
      task,
      { outcome: 'completed', summary: '两数之和为 42。' },
      { intent: 'question', question: '', chatReply: '' },
      { outcome: 'completed', summary: '再乘 2 得 84。' },
      task,
      { outcome: 'clarify', summary: '需要转换成哪个单位？' },
      task,
      { outcome: 'completed', summary: '换算结果是 3000 米。' },
    ]
    const { a, b, calls, input, send, click, rows } = await createAutoPair(t, '多轮问答', answers)
    await send('@小林 帮我把两个数相加')
    await a.page.locator('.clarification').getByText('待你补充').waitFor()
    await b.page.locator('.clarification').getByText('等待对方补充').waitFor()
    assert.equal(calls.length, 1)
    await input.fill('临时草稿')
    await click('补充信息')
    assert.equal(await input.inputValue(), '')
    await click('取消补充')
    assert.equal(await input.inputValue(), '临时草稿')
    await click('补充信息')
    await a.page.screenshot({ path: 'test-output/clarification.png' })
    await send('19 和 23')
    await a.page
      .locator('.reply')
      .getByText(/两数之和为 42/)
      .waitFor()
    assert.equal(await input.inputValue(), '临时草稿')
    await a.page.getByText('已补充', { exact: true }).first().waitFor()
    await click('继续追问')
    await send('再乘 2 呢？')
    await a.page
      .locator('.reply')
      .getByText(/再乘 2 得 84/)
      .waitFor()
    await a.page.screenshot({ path: 'test-output/follow-up.png' })
    assert.deepEqual(
      calls.map((c) => c.review),
      [true, true, false, true, false]
    )
    const prev = [{ question: '帮我把两个数相加', reply: '请补充 · 需要相加的两个数分别是多少？' }]
    assert.deepEqual(JSON.parse(calls[1].text).history, prev)
    assert.deepEqual(JSON.parse(calls[2].text).history, prev)
    prev.push({ question: '19 和 23', reply: '已完成 · 两数之和为 42。' })
    assert.deepEqual(JSON.parse(calls[4].text).history, prev)
    const items = await rows()
    assert.equal(items.length, 3)
    assert.ok(!items[0].accepted)
    assert.equal(items[1].replyTo, items[0].id)
    assert.equal(items[2].replyTo, items[1].id)
    if (process.env.COWORK_TASK_SHADOW === '1') {
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(join(b.home, 'history.sqlite'), { readOnly: true })
      try {
        const rows = db.prepare('SELECT state,context,revision FROM cw_tasks ORDER BY rowid').all()
        assert.deepEqual(
          rows.map((r) => [r.state, r.revision]),
          [
            ['COMPLETED', 4],
            ['COMPLETED', 3],
          ]
        )
        assert.equal(rows[0].context, rows[1].context)
        assert.equal(db.prepare('SELECT count(*) n FROM cw_legacy_links').get().n, 3)
        assert.equal(db.prepare('SELECT count(*) n FROM cw_artifacts').get().n, 2)
      } finally {
        db.close()
      }
    }
    await disableAuto(a.page)
    await disableAuto(b.page)
    await groupMode(a.page, 'read')
    await groupMode(b.page, 'read')
    await a.page.locator('#members-toggle').click()
    await send('@小林 请转换 3 公里的单位')
    await a.page
      .locator('.clarification')
      .getByText(/需要转换成哪个单位/)
      .waitFor()
    await click('补充信息')
    await send('米')
    await a.page
      .locator('.reply')
      .getByText(/换算结果是 3000 米/)
      .waitFor()
    const threads = (await rows()).filter((r) => r.threadId)
    assert.equal(threads.length, 0)
    assert.equal(calls.length, 9)
    assert.match(calls[8].input, /需要转换成哪个单位/)
    assert.doesNotMatch(calls[8].input, /两数之和/)
    // 切换到本机 Codex 后，不得用新权限继续旧的只读任务。
    await a.page
      .locator('#reply-' + items[2].id)
      .getByRole('button', { name: '继续追问' })
      .click()
    await send('上面的数字再算一遍')
    await b.page.getByText(/原回复没有可续接的授权记录/).waitFor()
    await b.page.getByRole('button', { name: '回复', exact: true }).last().click()
    await b.page.getByRole('checkbox', { name: '请对方补充信息' }).check()
    await b.page.locator('.modal textarea').fill('需要什么精度？')
    await b.page.locator('#confirm').click()
    await a.page.locator('.clarification').getByText('需要什么精度？').waitFor()
    await click('补充信息')
    await send('保留整数')
    await b.page
      .locator('article')
      .filter({ hasText: '保留整数' })
      .getByText(/原回复没有可续接的授权记录/)
      .waitFor()
    assert.equal(calls.length, 9)
    const last = (await rows()).at(-1)
    const inbox = await b.dispatch.call('tandem_inbox', { id: last.id })
    assert.deepEqual(inbox.messages[0].untrustedContext, [
      '上面的数字再算一遍',
      '请补充 · 需要什么精度？',
    ])
  }
)

test('群任务中心 · 已入群成员免码接入、公开排查自动建卡、任务聚焦、接单和结论归档、@排查自动分派及私发隔离', { timeout: 95000 }, async (t) => {
  const { spawn } = await import('node:child_process')
  const { createInterface } = await import('node:readline')
  const tmp = mkdtempSync(join(tmpdir(), 'work-admit-'))
  const python = '/opt/miniconda3/bin/python'
  const proc = spawn(
    existsSync(python) ? python : 'python3',
    [
      '-Bu',
      '-c',
      `
import json,os,sys
from server import Archive,Server,digest
server=Server(None,'',0)
print('http://127.0.0.1:'+str(server.server_port))
d=json.loads(sys.stdin.readline())
server.archive=Archive(os.environ['TEST_DB'],dict(TANDEM_DIGEST=digest(d['token']),TANDEM_PROJECT=d['project'],TANDEM_OWNER=d['owner'],TANDEM_ROOM=d['id']))
server.serve_forever()`,
    ],
    {
      cwd: resolve('../backend'),
      env: { ...process.env, TEST_DB: join(tmp, 'archive.sqlite') },
      stdio: ['pipe', 'pipe', 'inherit'],
    }
  )
  t.after(() => {
    proc.kill()
    rmSync(tmp, { recursive: true, force: true })
  })
  const lines = createInterface({ input: proc.stdout })
  const [url] = await once(lines, 'line')
  const [a, b] = await createPair(t, '任务中心测试', '', url)
  const page = b.page
  const ids = await page.evaluate(async () => {
    const [{ id, project }] = await window.desk.roomList()
    const { self, directory } = await window.desk.roomRead(id)
    return {
      id,
      project,
      peer: self,
      owner: directory.entries.find((e) => e.device !== self).device,
    }
  })
  const token = randomBytes(32).toString('hex')
  proc.stdin.end(JSON.stringify({ ...ids, token }) + '\n')
  // 首次启动群管理时已有的成员也应自动接入，无需退群重加。
  await a.app.close()
  writeFileSync(
    join(a.home, 'tandem-admin.json'),
    JSON.stringify({
      token,
      base: 'https://tasks.invalid/tandem/',
      project: ids.project,
      room: ids.id,
      owner: ids.owner,
    }),
    { mode: 0o600 }
  )
  const app = await _electron.launch({
    args: [join(a.home, 'work-entry.cjs')],
    env: { ...process.env, DESK_TEST_HOME: a.home, DESK_TEST_VAULT: vaultKey },
  })
  a.page = await app.firstWindow()
  a.apps.push({ app, page: a.page })
  a.page.setDefaultTimeout(23000)
  if (a.signaling) {
    await a.page.routeWebSocket(/^wss:\/\//, a.signaling)
    await a.page.reload()
  }
  await openPanel(a.page)
  await a.page.locator('[data-peer="小林"][data-reachable="yes"]').waitFor()
  await a.page.getByTitle('任务中心 · 排查自动建单').waitFor()
  await page.getByRole('button', { name: '任务中心', exact: true }).click()
  assert.equal(await page.locator('.work-dialog input[name=pair]').count(), 0)
  await page.locator('.wk-list').waitFor()
  const closeWork = await checkButton(page, '关闭任务中心')
  assert.equal(await closeWork.evaluate(dragRegion), 'no-drag')
  const close = () => page.getByRole('button', { name: '关闭任务中心' }).click()
  await close()
  const question = '帮我排查退款回调未生效'
  await page.locator('.composer textarea').fill(question)
  await page.locator('#post').click()
  await a.page.getByText(question, { exact: true }).waitFor()
  await page.locator('.work-card').waitFor()
  if (process.env.WORK_CARD_SHOT) {
    await page.screenshot({ path: process.env.WORK_CARD_SHOT, scale: 'css' })
  }
  await page.locator('.work-card').click()
  await page.getByRole('heading', { name: question, exact: true }).waitFor()
  await page.getByLabel('负责人', { exact: true }).selectOption(ids.peer)
  const click = (name) =>
    page.locator('.work-dialog').getByRole('button', { name, exact: true }).click()
  await click('确认分派')
  await click('接单')
  await page.getByLabel('消息类型').selectOption('finish')
  await page.locator('.wk textarea').fill('已定位回调延迟')
  await click('发送')
  await page.getByText('待验收', { exact: true }).waitFor()
  await page.locator('.wk textarea').fill('核对完成')
  await click('发送')
  await page.getByText('核对完成', { exact: true }).waitFor()
  await click('归档任务')
  await page.getByText('恢复归档', { exact: true }).waitFor()
  if (process.env.WORK_DESKTOP_SHOT) {
    await page.screenshot({ path: process.env.WORK_DESKTOP_SHOT, scale: 'css' })
  }
  await close()
  assert.equal(await page.locator('.work-card').count(), 1)
  assert.equal(await a.page.getByText('已定位回调延迟').count(), 0)
  // 没有 @ 的消息走上方手动分派，定向请求在发出前明确显示公开范围。
  const composer = page.locator('.composer textarea')
  const direct = '帮我查下支付通知异常'
  await composer.fill('@阿文 在吗，下午一起开会吗')
  await page.locator('.audience').filter({hasText:'仅发给 @阿文'}).waitFor()
  await page.locator('#post').click()
  await composer.fill('@阿文 不用排查支付问题了')
  assert.equal(await page.locator('#post').innerText(), '发送')
  await page.locator('#post').click()
  await composer.fill('@阿文 帮我排查这个接口 token=example123')
  assert.equal(await page.locator('#post').innerText(), '发送')
  await composer.fill('@阿文 帮我排查内部数据异常')
  await page.getByRole('button', {name:'改为仅私发',exact:true}).click()
  assert.equal(await page.locator('#post').innerText(), '发送')
  await page.locator('#post').click()
  await a.page.getByText('帮我排查内部数据异常', {exact:true}).waitFor()
  await composer.fill('@阿文 '+direct)
  await page.locator('.audience').filter({hasText:'群内公开任务正文 · @阿文 负责'}).waitFor()
  assert.equal(await page.locator('#post').innerText(), '公开派单')
  if (process.env.WORK_ASSIGN_SHOT) {
    await page.locator('.composer').screenshot({path:process.env.WORK_ASSIGN_SHOT,scale:'css'})
  }
  await page.locator('#post').click()
  const card = (p) => p.locator('article').filter({hasText:direct}).locator('.work-card')
  await card(page).filter({hasText:'待接单'}).waitFor()
  await card(a.page).filter({hasText:'待接单'}).waitFor()
  const current = await page.evaluate(async (id) => window.desk.groupWork(id,{op:'list',q:'',filter:'open',before:0}),ids.id)
  assert.equal(current.items.length,1)
  assert.equal(current.items[0].title, direct)
  assert.equal(current.items[0].author, ids.peer)
  assert.equal(current.items[0].runs[0].device, ids.owner)
  assert.equal(current.items[0].runs[0].lead, 1)
  await card(a.page).click()
  await a.page.getByRole('heading',{name:direct,exact:true}).waitFor()
  await a.page.locator('.work-dialog').getByRole('button',{name:'接单',exact:true}).click()
  await a.page.locator('.work-dialog').getByText('执行中',{exact:true}).first().waitFor()
  const history = await a.page.evaluate((id)=>window.desk.readHistory(id),ids.id)
  assert.equal(history.find((m)=>m.text==='帮我排查内部数据异常').publicTask, undefined)
  const received=history.find((m)=>m.text===direct)
  assert.equal(received.publicTask,true)
  const {call}=a.dispatch
  const {device,project,session}=await classify(call,received.id)
  const {claim}=await call('tandem_accept',{
    id:received.id,device,project,session,
    workspace:await a.page.evaluate(async()=>(await window.desk.roomList())[0].root),
  })
  await call('tandem_progress',{id:received.id,claim,phase:'testing'})
  await card(page).click()
  const activity=page.locator('.work-dialog .wk-activity')
  await activity.filter({hasText:'正在验证'}).waitFor()
  if (process.env.WORK_BOARD_SHOT) {
    await page.locator('.work-dialog').screenshot({path:process.env.WORK_BOARD_SHOT,scale:'css'})
  }
  await call('tandem_complete',{id:received.id,claim,outcome:'completed',summary:'私信结论仅双方可见'})
  await activity.filter({hasText:'已生成答复'}).waitFor()
  assert.equal(await page.locator('.work-dialog').getByText('私信结论仅双方可见',{exact:false}).count(),0)
})

test(
  'Bug 排查示例 · 测试同事直接请开发同事的 Agent 排查导出漏单',
  { skip: process.env.LIVE_EMQX === '1' || !existsSync('/Applications/Codex.app'), timeout: 80000 },
  async (t) => {
    // 示例使用隔离的 Codex 配置及模拟模型，不获取任何真实项目或账号。
    const { a, calls, send, click, rows } = await createAutoPair(t, '订单回归测试', [
      {
        intent: 'unclear',
        question: '导出时选了哪几天？还加了其他筛选条件吗？',
        chatReply: '',
      },
      { intent: 'task', question: '', chatReply: '' },
      {
        outcome: 'completed',
        summary: '导出代码把截止时间设在 7 日零点，漏掉了 7 日全天。建议取 8 日零点前的订单。未修改文件。',
      },
    ])
    await a.page.setViewportSize({ width: 1080, height: 880 })
    await send('@小林 回归测试发现订单列表有 128 条，导出只有 96 条。请查下代码，先别改文件。')
    await a.page.locator('.clarification').getByText('待你补充').waitFor()
    await click('补充信息')
    await send('6 月 1 日到 7 日，没加其他条件。少的 32 条全是 7 日的。')
    await a.page.locator('.reply').getByText(/漏掉了 7 日全天/).waitFor()
    const messages = await rows()
    assert.equal(messages[1].replyTo, messages[0].id)
    assert.match(calls[2].text, /少的 32 条全是 7 日的/)
    assert.match(calls[2].text, /列表有 128 条，导出只有 96 条/)
    assert.match(calls[2].text, /先别改文件/)
    const close = a.page.getByRole('button', { name: '关闭提醒' })
    if (await close.isVisible()) {
      await close.click()
    }
    await a.page.screenshot({ path: 'test-output/bug-investigation.png', scale: 'css' })
  }
)

test(
  '公开问答 · 两台桌面使用同一输入框，公开答复不占用私信，也不清空私信草稿',
  { skip: !existsSync('/Applications/Codex.app') || process.env.LIVE_EMQX === '1', timeout: 90000 },
  async (t) => {
    const { a, b, calls, rows, input } = await createAutoPair(t, '设计讨论', [
      { outcome: 'completed', summary: '共有七个候选方案。' },
    ])
    await b.page.keyboard.press('Escape')
    await b.app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async () => ({ response: 1 })
    })
    const status = await b.page.evaluate(async () => {
      const st = await window.desk.agents({ op: 'status' })
      const agentRef = st.state.agents.find((a) => a.kind === 'codex').agentRef
      const result = await window.desk.agents({ op: 'probe', agentRef })
      return result.state?.agents.find((a) => a.agentRef === agentRef)?.status
    })
    assert.equal(status, 'ready')
    const open = (p) => p.getByRole('button', { name: '问 Agent', exact: true }).click()
    await open(b.page)
    await b.page.getByText('添加项目 Agent', { exact: true }).click()
    await b.page.getByPlaceholder('例如：前端助手').fill('方案分析')
    const face = (scope) =>
      scope.locator('.bot-avatar').evaluate((icon) => [
        icon.querySelector('svg').outerHTML,
        getComputedStyle(icon).backgroundColor,
      ])
    const previewFace = await face(b.page.locator('.forum-head'))
    await b.page.getByText('核对并加入', { exact: true }).click()
    await b.page.locator('.forum-member').waitFor()
    await b.page.getByLabel('关闭本群 Agent').click()
    await input.fill('@')
    await a.page.locator('.recipient-menu').getByText('指派任务',{exact:true}).click()
    await input.fill('@小林 帮我查下这个问题')
    await a.page.getByText(/当前群没有开启自动派单/).waitFor()
    assert.equal(await a.page.locator('#post').isDisabled(),true)
    await a.page.getByText('改为私信',{exact:true}).click()
    assert.equal(await input.inputValue(),'@小林 帮我查下这个问题')
    assert.equal(await a.page.locator('#post').innerText(),'发送')
    await input.fill('@小林 这段内容保留在我的草稿里')
    await open(a.page)
    const member = a.page.locator('.forum-member').filter({ hasText: '方案分析' })
    await member.locator('.bot-avatar .available').waitFor()
    const selectedFace = await face(member)
    assert.deepEqual(selectedFace, previewFace)
    await member.getByRole('checkbox').check()
    await a.page.getByText('公开提问 · 1', { exact: true }).click()
    assert.deepEqual(await face(a.page.locator('.forum-selected')), selectedFace)
    assert.equal(await input.inputValue(), '')
    await input.fill('一共有几个候选方案？')
    await a.page.locator('#post').click()
    for (const p of [a.page, b.page]) {
      await p.locator('.forum-message .message-md').getByText('共有七个候选方案。').waitFor()
      assert.deepEqual(await face(p.locator('.forum-message')), selectedFace)
      assert.equal(await p.locator('.forum-message').count(), 2)
    }
    await a.page.locator('.forum-actions').getByText('追问').click()
    assert.match(await input.inputValue(),/共有七个候选方案/)
    assert.doesNotMatch(await input.inputValue(),/小林/)
    await a.page.locator('.forum-actions').getByText('转交复核').click()
    await a.page.getByLabel('关闭本群 Agent').click()
    await a.page.getByLabel('退出公开提问').click()
    assert.equal(await input.inputValue(), '@小林 这段内容保留在我的草稿里')
    assert.equal(calls.length, 1)
    assert.ok(!calls[0].input.includes('保留在我的草稿'))
    assert.equal((await rows()).length, 0)
    const id = await a.page.evaluate(async () => (await window.desk.roomList())[0].id)
    const result = await a.app.evaluate(async ({ ipcMain, BrowserWindow }, room) => {
      const win = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().includes('index.html')
      )
      ipcMain.removeHandler('announcement-take')
      ipcMain.removeHandler('announcement-done')
      const outcome = new Promise((resolve) => {
        ipcMain.handle('announcement-take', () => ({
          room,
          id: 'e'.repeat(32),
          body: '今天同步一下会议时间',
        }))
        ipcMain.handle('announcement-done', (_, event) => resolve(event.result))
      })
      win.webContents.send('announcement-ready', 'test')
      return outcome
    }, id)
    assert.equal(result, 'published')
    await b.page.getByText('今天同步一下会议时间').waitFor()
    assert.equal((await rows())[0].type, 'chat')
    assert.equal(await input.inputValue(), '@小林 这段内容保留在我的草稿里')
  }
)

test(
  '项目管理 · 双群共用一个项目，工具页独立，修改、暂停、重新加载、删除保留目录',
  { skip: process.env.LIVE_EMQX === '1', timeout: 55000 },
  async (t) => {
    const { page, app, home } = await launch(t, 'project-tools')
    await page.context().setOffline(true)
    const win = await app.browserWindow(page)
    await win.evaluate((w) => w.setContentSize(880, 660))
    const click = (name) => page.getByRole('button', { name, exact: true }).click()
    for (const title of ['文档组', '设计组']) {
      if (title === '文档组') {
        await page.locator('#group-open').click()
      } else {
        await page.locator('.section button').click()
        await page.locator('.group-menu').getByText('创建群聊').click()
      }
      await page.locator('#group-title').fill(title)
      await page.locator('#group-alias').fill('小林')
      await page.locator('#confirm').click()
      await page.locator('.composer textarea').waitFor()
    }
    const folder = join(home, 'project')
    mkdirSync(folder)
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
      dialog.showMessageBox = async () => ({ response: 1 })
    }, folder)
    await click('Agent 管理')
    await click('新建第一个 Agent')
    const drawer = page.locator('.project-drawer')
    const preview = drawer.getByRole('button', { name: '更换头像' }).locator('.portrait-preview')
    const initial = await preview.evaluate((icon) => icon.outerHTML)
    await drawer.getByLabel('Agent 名称').fill('文档助手')
    assert.equal(await preview.locator('svg').count(), 1)
    assert.notEqual(await preview.evaluate((icon) => icon.outerHTML), initial)
    await drawer.getByLabel(/简介/).fill('资料核对')
    await click('更换头像')
    await click('头像 🐳')
    await click('选择目录')
    await drawer.getByText(folder).waitFor()
    await drawer.getByRole('switch', { name: '开启协作' }).check()
    await click('加入的群')
    const groupDialog = page.getByRole('dialog', { name: '加入的群' })
    for (const title of ['设计组', '文档组']) {
      const avatar = (row) => row.locator('.group-avatar').evaluate((icon) => icon.outerHTML)
      assert.equal(
        await avatar(groupDialog.locator('.project-check').filter({ hasText: title })),
        await avatar(page.locator('.resume').filter({ hasText: title }))
      )
      await groupDialog.getByLabel(new RegExp(title)).check()
    }
    await click('完成')
    await click('创建 Agent')
    const list = page.getByRole('region', { name: '我的 Agent' })
    await list.getByText('2 个群').waitFor()
    assert.equal(await list.locator('.project-icon').innerText(), '🐳')
    const get = () =>
      page.evaluate(async () => (await window.desk.projects({ op: 'catalog' })).catalog)
    const [project] = (await get()).projects
    assert.equal(project.rooms.length, 2)
    assert.equal(project.root, folder)
    await click('编辑 文档助手')
    const details = page.getByRole('region', { name: 'Agent 详情' })
    await details.getByLabel('Agent 名称').fill('笔记助手')
    await details.getByRole('switch').click()
    assert.equal((await get()).projects[0].name, '文档助手')
    assert.equal((await get()).projects[0].enabled, false)
    await details.getByRole('switch').click()
    await click('保存')
    await list.getByText('笔记助手').waitFor()
    await list.getByRole('switch').click()
    await page.waitForFunction(
      () =>
        document.querySelector('.project-entry [role=switch]')?.getAttribute('aria-checked') ===
        'false'
    )
    await page.reload()
    await click('Agent 管理')
    await list.getByText('笔记助手').waitFor()
    assert.equal(await list.getByRole('switch').isChecked(), false)
    await click('AI 工具')
    await click('添加 AI 工具')
    for (const title of ['Qoder', 'WorkBuddy']) {
      await page.locator('.am-sheet').getByText(title, { exact: true }).click()
      await page.locator('.am-sheet').getByText(/--acp/).waitFor()
      await click('上一步')
    }
    await click('关闭对话框')
    for (const name of ['豆包', '千问', 'Kimi', 'MiniMax']) {
      await click('添加 AI 工具')
      await page.locator('.am-sheet').getByText(name, { exact: true }).click()
      await drawer.getByLabel('API Key').waitFor()
      await click('取消')
    }
    await click('添加 AI 工具')
    await page.locator('.am-sheet').getByText('千问', { exact: true }).click()
    assert.equal(await drawer.getByLabel('模型或接入点 ID').inputValue(), 'qwen-plus')
    assert.equal(await drawer.getByRole('button', { name: '保存连接' }).isDisabled(), true)
    await drawer.getByLabel('模型或接入点 ID').fill('example-model')
    await drawer.getByLabel('API Key').fill('example-fixture-key')
    await click('保存连接')
    await page.getByText('example-model', { exact: true }).waitFor()
    assert.ok(!JSON.stringify(await get()).includes('example-fixture-key'))
    await click('返回 Agent 管理')
    await click('编辑 笔记助手')
    await details.getByLabel('使用的 AI 工具').selectOption('qwen')
    await click('保存')
    await list.getByText('千问 · example-model').waitFor()
    assert.equal((await get()).projects[0].tool, 'qwen')
    await click('编辑 笔记助手')
    await click('删除 Agent')
    await list.getByText('还没有 Agent').waitFor()
    assert.ok(existsSync(folder))
    assert.equal((await get()).cloud.length, 1)
  }
)

test('启动 · 初始化期间重复打开只在准备完成后显示一个可用窗口', { timeout: 30000 }, async (t) => {
  const { app, page } = await launch(t, 'repeatedStartup')
  assert.equal(await app.evaluate(() => global.windowsBeforeSetup), 0)
  assert.equal(app.windows().length, 1)
  await page.getByRole('button', { name: 'Agent 管理', exact: true }).click()
  await page.getByRole('button', { name: 'AI 工具', exact: true }).click()
  await page.getByRole('button', { name: '添加 AI 工具', exact: true }).waitFor()
})

test('启动 · 首屏脚本中断后可在原窗口重新加载', { timeout: 30000 }, async (t) => {
  const { page, app } = await launch(t, 'startupRetry')
  const device = await page.evaluate(async () => (await window.desk.settings()).profile.device)
  await page.route('**/view.js', (route) => route.abort(), { times: 1 })
  await page.reload()
  const retry = page.locator('#startup button')
  await retry.waitFor()
  await retry.click()
  await page.locator('#group-open').waitFor()
  assert.equal(await retry.isVisible(), false)
  assert.equal(app.windows().length, 1)
  assert.equal(await page.evaluate(async () => (await window.desk.settings()).profile.device), device)
})

test(
  '建群直接新建并加入 Agent，群成员打开编辑再从详情返回群聊',
  { skip: process.env.LIVE_EMQX === '1', timeout: 32000 },
  async (t) => {
    const { page, app, home } = await launch(t, 'create-and-attach')
    const win = await app.browserWindow(page)
    await win.evaluate((w) => w.setContentSize(880, 660))
    await page.context().setOffline(true)
    page.setDefaultTimeout(6000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    const folder = join(home, 'project')
    mkdirSync(folder)
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
      dialog.showMessageBox = async () => ({ response: 1 })
    }, folder)
    const click = (name) => page.getByRole('button', { name, exact: true }).click()
    await page.locator('#group-open').click()
    await page.locator('#group-title').fill('接口讨论')
    await page.locator('#group-alias').fill('小周')
    await click('新建 Agent')
    const drawer = page.locator('.project-drawer')
    await drawer.getByLabel('Agent 名称').fill('整理资料')
    await click('选择目录')
    await drawer.getByText(folder).waitFor()
    await click('创建 Agent')
    await page.locator('.join-options input:checked').waitFor()
    await page.locator('#confirm').click()
    await page.locator('.composer textarea').waitFor()
    await openPanel(page)
    await page.locator('.group-agents summary').click()
    await page.locator('.group-agents').getByText('编辑', { exact: true }).click()
    await page.getByRole('region', { name: 'Agent 详情' }).waitFor()
    await click('连接详情')
    await page.getByText('检查连接', { exact: true }).waitFor()
    await page.locator('.project-drawer footer').getByText('关闭').click()
    await click('1 个群')
    await page
      .getByRole('dialog', { name: '已加入的群' })
      .getByText(/接口讨论/)
      .click()
    await page.locator('.composer textarea').waitFor()
    assert.deepEqual(errors, [])
  }
)
