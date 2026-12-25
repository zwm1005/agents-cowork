import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { dragRegion } from './dialog-controls.mjs'

const home = mkdtempSync(join(tmpdir(), 'cowork-agent-settings-'))
const skip = process.platform === 'darwin' && !existsSync('/Applications/Google Chrome.app')
let browser
before(async () => {
  if (skip) {
    return
  }
  await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
      import { createRoot } from 'react-dom/client'
      import { AgentManager,openAgentManager,closeAgentManager } from './src/agents/settings'
      import './src/view.css'
      const inline=location.search==='?inline'
      const props=inline ? {
        onTabChange:(tab)=>window.testTab=tab,
        onPendingChange:(count)=>window.testPending=count,
        phonePairing:<button id="pair" onClick={()=>window.paired=true}>手机配对</button>,
      } : {}
      const root=document.getElementById('app')
      if(inline) {
        root.style.cssText='display:flex;width:100%;height:100dvh'
      }
      createRoot(root).render(<><button id="entry" onClick={()=>openAgentManager()}>打开</button><AgentManager {...props}/></>)
      window.openAgentManager=openAgentManager
      window.closeAgentManager=closeAgentManager
    `,
    },
    bundle: true,
    platform: 'browser',
    jsx: 'automatic',
    target: 'chrome120',
    outfile: join(home, 'app.js'),
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  copyFileSync('assets/mark.svg', join(home, 'mark.svg'))
  writeFileSync(
    join(home, 'index.html'),
    '<meta charset="utf-8"><link rel="stylesheet" href="./app.css"><div id="app"></div><script src="app.js"></script>'
  )
  browser = await chromium.launch({ channel: 'chrome' })
})
after(async () => {
  await browser?.close()
  rmSync(home, { recursive: true, force: true })
})
const click = (page, name) => page.getByRole('button', { name, exact: true }).click()
async function addCustomAgent(page) {
  assert.equal(await page.getByRole('button', { name: /自定义 Agent/ }).count(), 0)
  await click(page, '添加 Agent')
  await page.locator('.am-sheet').getByText('自定义 Agent', { exact: true }).click()
}
async function shot(page, name) {
  if (process.env.AGENT_SNAPSHOT_DIR) {
    await page.screenshot({ path: join(process.env.AGENT_SNAPSHOT_DIR, name + '.png') })
  }
}
async function fixture(t, inline = false) {
  const viewport =
    inline === 'projects' ? { width: 1080, height: 742 } : { width: 1320, height: 860 }
  const page = await browser.newPage({ viewport })
  t.after(async () => page.close())
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  t.after(() => assert.deepEqual(errors, []))
  page.setDefaultTimeout(8000)
  await page.addInitScript(() => {
    const program = {
      agentRef: 'codex',
      kind: 'codex',
      source: 'desktop',
      label: 'Codex',
      status: 'ready',
      revision: 1,
      path: '/Applications/Codex.app',
      enabled: true,
      canDelegate: true,
      version: '1.0.0',
      networkRef: 'direct',
      proxy: { mode: 'off' },
      workspace: '/demo/refund',
      features: ['start', 'resume', 'approval', 'cancel', 'stream', 'isolatedAnalysis'],
    }
    const preview = {
      discoveryRef: 'preview',
      cardUrl: 'https://test.example/.well-known/agent-card.json',
      name: '知识库服务',
      endpoint: 'https://test.example/v1/rpc',
      skills: ['查询知识库'],
      expires: Date.now() + 120000,
      version: '1',
    }
    const state = (window.testState = {
      outbound: true,
      agents: [
        { ...program, proxy: { mode: 'auto' } },
        {
          ...program,
          agentRef: 'claude',
          kind: 'claude',
          label: 'Claude Code',
          source: 'cli',
          path: '/bin/claude',
          proxy: { mode: 'manual', address: 'http://127.0.0.1:7897' },
        },
        { ...program, agentRef: 'dsh', kind: 'dsh', label: 'DeepSeek Harness' },
        {
          ...program,
          agentRef: 'open',
          kind: 'acp',
          source: 'opencode',
          label: 'OpenCode',
          status: 'pending',
          canDelegate: false,
        },
        {
          ...program,
          agentRef: 'remote',
          kind: 'a2a',
          label: '远程分析',
          source: 'remote',
          features: ['start', 'remoteText', 'taskQuery', 'cancel'],
          remote: { ...preview, alias: '团队凭据', status: 'verified' },
        },
      ],
      groups: [
        {
          id: 'team',
          title: '交易研发组',
          root: '/demo/refund',
          mode: 'read',
          revision: 3,
          agentRef: 'codex',
          members: [],
        },
      ],
      phone: {
        connected: true,
        devices: [
          {
            account: '测试手机',
            id: 'device',
            boundAt: 1700000000000,
            revision: 5,
            grants: [{ targetId: 't1', mode: 'view' }],
          },
        ],
        targets: [
          {
            agentRef: 'claude',
            targetId: 't1',
            target: 'local',
            label: '本机助手',
            workspaceLabel: 'refund',
          },
          { agentRef: 'remote', targetId: 't2', target: 'remoteText', label: '远程分析' },
        ],
      },
      approvals: [],
      runs: [],
    })
    const calls = (window.testCalls = [])
    window.desk = {
      onAgentChange(cb) {
        window.testChange = cb
        return () => {}
      },
      async agents(command) {
        if (command.op !== 'status') {
          calls.push(command)
        }
        if (command.op === 'mcpServers') {
          return { ok: true, mcpServers: ['library'] }
        }
        if (command.op === 'mcpTools') {
          return {
            ok: true,
            mcpCatalog: {
              server: 'library',
              revision: 'a'.repeat(64),
              tools: [
                { name: 'find_note', stamp: 'b'.repeat(64) },
                { name: 'list_notes', stamp: 'c'.repeat(64) },
              ],
            },
          }
        }
        if (command.op === 'setProxy') {
          const a = state.agents.find((a) => a.agentRef === command.agentRef)
          if (command.revision !== a.revision) {
            return { ok: false, error: '配置已变化' }
          }
          Object.assign(a, {
            proxy: command.proxy,
            networkRef: 'direct',
            status: 'pending',
            revision: a.revision + 1,
            canDelegate: false,
            features: [],
          })
          if (a.remote) {
            a.remote.status = 'pending'
          }
        }
        if (command.op === 'discover') {
          return command.address.includes('bad')
            ? { ok: false, error: '服务卡片读取失败' }
            : { ok: true, preview }
        }
        if (command.op === 'choose') {
          return { ok: true, path: '/demo/agent' }
        }
        if (command.op === 'trial') {
          state.approvals = [
            {
              action: 'outboundText',
              source: '本机试运行',
              approvalId: 'approval',
              runId: 'job',
              agentRef: 'remote',
              label: '远程分析',
              text: command.text,
              destination: preview.endpoint,
              expires: Date.now() + 100000,
            },
          ]
          window.testChange({ approval: true })
        }
        if (command.op === 'decide') {
          state.approvals = []
          state.runs = [
            {
              runId: 'job',
              agentRef: 'remote',
              entry: 'local',
              source: '本机试运行',
              state: 'completed',
              at: Date.now(),
              label: '远程分析',
              answer: '<img src=x onerror=alert(1)>',
            },
          ]
        }
        return { ok: true, state: structuredClone(state) }
      },
    }
  })
  if (inline === 'tools' || inline === 'projects') {
    await page.addInitScript(() => {
      const catalog = (window.toolCatalog = {
        installed: ['WorkBuddy · Desktop', 'Qoder'],
        projects: [],
        cloud: [
          {
            provider: 'kimi',
            enabled: true,
            verified: true,
            revision: 'example',
            model: 'kimi-k2.5',
            proxy: { mode: 'auto' },
          },
          {
            provider: 'qwen',
            enabled: false,
            verified: true,
            revision: 'standby',
            model: 'offline-qwen',
            proxy: { mode: 'off' },
          },
        ],
        desktops: [
          { id: 'desk-qoder', registered: false, connected: false, ready: false, busy: false },
          { id: 'desk-workbuddy', registered: true, connected: true, ready: false, busy: false },
        ],
      })
      window.toolCalls = []
      window.desk.projects = async (command) => {
        window.toolCalls.push(command)
        if (command.op === 'diagnose') {
          return {
            check: {
              platform: 'darwin',
              at: Date.now(),
              history: true,
              files: false,
              network: true,
            },
          }
        }
        if (command.op === 'desktop') {
          catalog.desktops.find((d) => d.id === command.id).registered = command.enable
        }
        return { catalog: structuredClone(catalog) }
      }
    })
  }
  await page.goto(pathToFileURL(join(home, 'index.html')).href + (inline ? '?inline' : ''))
  await page.waitForFunction(() => !!window.testChange)
  if (inline) {
    await page.addStyleTag({
      content: '@media(min-width:800px){#entry{width:clamp(202px,21.8vw,260px)}}',
    })
    assert.equal(await page.locator('.am-workspace').count(), 0)
    await page.locator('#entry').click()
    if (inline === 'projects') {
      await page.locator('.projects').waitFor()
      return page
    }
    if (inline === 'tools') {
      await click(page, 'AI 工具')
    }
    await page.locator('.am-instances').waitFor()
    return page
  }
  assert.equal(await page.locator('.am-window').innerHTML(), '')
  await page.locator('#entry').click()
  await page.locator('.am-detail').waitFor()
  return page
}
const last = (page) => page.evaluate(() => window.testCalls.at(-1))
test('只读 MCP 白名单 · 按群选择工具，不指定成员', { skip }, async (t) => {
  const page = await fixture(t)
  await click(page, '群工具')
  await click(page, '管理工具')
  assert.equal(await page.getByRole('button', { name: '保存工具' }).isDisabled(), true)
  await click(page, '选择服务')
  await page.getByLabel('只读 MCP 服务').selectOption('library')
  await click(page, '读取工具')
  const box = page.getByRole('checkbox', { name: 'find_note' })
  assert.equal(await box.isChecked(), false)
  await box.check()
  assert.equal(await page.getByRole('checkbox', { name: 'list_notes' }).isChecked(), false)
  await click(page, '保存工具')
  assert.deepEqual(await last(page), {
    op: 'groupTools',
    groupId: 'team',
    revision: 3,
    mcp: {
      server: 'library',
      revision: 'a'.repeat(64),
      tools: [{ name: 'find_note', stamp: 'b'.repeat(64) }],
    },
  })
})

test('Agent 设置 · 长表单独立滚动，底栏不遮挡名称输入框', { skip }, async (t) => {
  const page = await fixture(t)
  await page.setViewportSize({ width: 1080, height: 742 })
  await addCustomAgent(page)
  await page.locator('.am-choice').filter({ hasText: '本机程序' }).click()
  const name = page.getByLabel('Agent 名称')
  const body = page.locator('.am-sheet .am-body')
  const footer = page.locator('.am-sheet .am-bottom')
  const initial = await name.boundingBox()
  assert.ok(initial.y + initial.height <= (await footer.boundingBox()).y - 4)
  await shot(page, 'custom-local')
  for (const size of [
    { width: 1080, height: 742 },
    { width: 840, height: 630 },
    { width: 390, height: 568 },
  ]) {
    await page.setViewportSize(size)
    await body.evaluate((el) => (el.scrollTop = 0))
    const before = await footer.boundingBox()
    assert.ok(await body.evaluate((el) => el.scrollHeight > el.clientHeight), '表单正文应可滚动')
    await body.evaluate((el) => (el.scrollTop = el.scrollHeight))
    assert.deepEqual(await footer.boundingBox(), before)
    assert.ok(await body.evaluate((el) => el.scrollTop > 0))
    const box = await name.boundingBox()
    assert.ok(box.y >= (await body.boundingBox()).y && box.y + box.height <= before.y)
    await page.mouse.click(box.x + box.width - 18, box.y + box.height / 2)
    assert.ok(await name.evaluate((el) => document.activeElement === el))
    await page.keyboard.type('test')
    assert.equal(await name.inputValue(), 'test')
    await name.fill('')
  }
  await click(page, '取消')
  await page.locator('.am-sheet').waitFor({ state: 'hidden' })
})

test('Agent 设置 · 本机程序图标、目录和远程详情、读取卡片失败重试、凭据不保留', { skip }, async (t) => {
  const page = await fixture(t)
  const icon = page.locator('.am-detail .am-mark.codex svg')
  assert.equal(await icon.count(), 1)
  assert.ok(await icon.isVisible())
  assert.equal(await icon.getAttribute('width'), '36')
  const gradients = await page.locator('.am-mark.codex svg').evaluateAll((icons) =>
    icons.map((svg) => {
      const id = svg.querySelector('linearGradient')?.id
      return id && svg.querySelector('path')?.getAttribute('fill') === 'url(#' + id + ')' ? id : null
    })
  )
  assert.ok(gradients.length >= 2 && gradients.every(Boolean))
  assert.equal(new Set(gradients).size, gradients.length)
  assert.ok(await page.locator('.am-list .am-mark.dsh path[fill="#4D6BFE"]').isVisible())
  await shot(page, 'overview')
  await page.locator('.am-list button').filter({ hasText: '远程分析' }).click()
  const detail = await page.locator('.am-detail').innerText()
  assert.match(detail, /JSON-RPC/)
  assert.doesNotMatch(detail, /工作区|程序位置|修改文件|共享桌面/)
  await click(page, '更换凭据')
  assert.equal(
    await page.getByLabel('服务域名或 Agent Card 完整地址').inputValue(),
    'https://test.example/.well-known/agent-card.json'
  )
  await click(page, '取消')
  await addCustomAgent(page)
  const addr = page.getByLabel('服务域名或 Agent Card 完整地址')
  for (const bad of [
    'http://bad.example',
    '127.0.0.1',
    'localhost',
    'https://test.example/?token=no',
  ]) {
    await addr.fill(bad)
    assert.equal(await page.getByRole('button', { name: '读取 Agent Card' }).isDisabled(), true)
  }
  await addr.fill('bad.example')
  await click(page, '读取 Agent Card')
  await page.getByRole('alert').waitFor()
  assert.equal(await addr.inputValue(), 'bad.example')
  await addr.fill('test.example')
  await page.getByText('已接入这个地址', { exact: false }).waitFor()
  await click(page, '读取 Agent Card')
  await page.setViewportSize({ width: 840, height: 630 })
  await page.getByLabel('凭据别名').fill('验证别名')
  await page.keyboard.press('Tab')
  const token = page.getByLabel('Bearer 凭据')
  assert.ok(await token.evaluate((el) => document.activeElement === el))
  const tokenBox = await token.boundingBox()
  assert.ok(tokenBox.y + tokenBox.height <= (await page.locator('.am-bottom').boundingBox()).y)
  await page.getByLabel('Bearer 凭据').fill('Bearer bad')
  await click(page, '确认添加')
  assert.equal((await last(page)).op, 'discover')
  await page.getByLabel('Bearer 凭据').fill('do-not-display')
  await shot(page, 'add')
  await addr.fill('changed.example')
  assert.equal(await page.getByLabel('Bearer 凭据').count(), 0)
  await click(page, '读取 Agent Card')
  assert.equal(await page.getByLabel('Bearer 凭据').inputValue(), '')
  await page.getByLabel('凭据别名').fill('验证别名')
  await page.getByLabel('Bearer 凭据').fill('test-secret')
  await click(page, '确认添加')
  assert.deepEqual(await last(page), {
    op: 'saveRemote',
    proxy: { mode: 'off' },
    discoveryRef: 'preview',
    label: '知识库服务',
    alias: '验证别名',
    token: 'test-secret',
  })
  assert.equal(await page.locator('input[type=password]').count(), 0)
  await page.keyboard.press('Escape')
  await page.locator('.am-window').waitFor({ state: 'hidden' })
})
test(
  'Agent 设置 · 自定义本机程序按数组提交，群工具不含远程外发，手机授权保留其他目标',
  { skip },
  async (t) => {
    const page = await fixture(t)
    await addCustomAgent(page)
    await page.locator('.am-choice').filter({ hasText: '本机程序' }).click()
    assert.equal(await page.getByLabel('程序位置').isEditable(), false)
    await click(page, '浏览…')
    await page.getByLabel('启动参数').fill('acp\nwith spaces')
    await mode(page, '手动代理')
    await page.getByLabel('代理地址', { exact: true }).fill('9000')
    await page.getByLabel('Agent 名称').fill('专用助手')
    await click(page, '确认添加')
    assert.deepEqual(await last(page), {
      op: 'register',
      kind: 'acp',
      source: 'custom',
      label: '专用助手',
      networkRef: 'direct',
      proxy: { mode: 'manual', address: 'http://127.0.0.1:9000' },
      path: '/demo/agent',
      args: ['acp', 'with spaces'],
    })
    await click(page, '群工具')
    assert.equal(await page.getByText('小周').count(), 0)
    await click(page, '管理工具')
    assert.equal(await page.locator('.am-choice').filter({ hasText: '远程分析' }).count(), 0)
    await shot(page, 'group-tools')
    await click(page, '取消')
    await click(page, '手机权限')
    await click(page, '管理授权')
    await page.getByRole('checkbox').check()
    await click(page, '保存权限')
    assert.deepEqual((await last(page)).update, {
      id: 'device',
      boundAt: 1700000000000,
      revision: 5,
      grants: [
        { targetId: 't1', mode: 'view' },
        { targetId: 't2', mode: 'execute' },
      ],
    })
  }
)
test(
  'Agent 设置 · 试运行审批不会被提交响应覆盖，长正文、窄屏、纯文本结果与外部唤起',
  { skip },
  async (t) => {
    const page = await fixture(t)
    await page.setViewportSize({ width: 390, height: 768 })
    await page.locator('.am-list button').filter({ hasText: '远程分析' }).click()
    await shot(page, 'small')
    await click(page, '试运行')
    const text = '原始正文'.repeat(550)
    await page.getByLabel('发送正文').fill(text)
    await click(page, '提交发送确认')
    await page.locator('.am-approval').waitFor()
    assert.equal(await page.locator('.am-request .am-text').textContent(), text)
    assert.equal(
      await page.locator('.am-scroll').evaluate((el) => el.scrollWidth === el.clientWidth),
      true
    )
    await shot(page, 'approval')
    await click(page, '仅本次允许')
    assert.deepEqual(await last(page), {
      op: 'decide',
      runId: 'job',
      approvalId: 'approval',
      decision: 'allowOnce',
    })
    await click(page, '执行记录')
    await page.getByText('查看回复').click()
    assert.equal(
      await page.locator('.am-run .am-text').textContent(),
      '<img src=x onerror=alert(1)>'
    )
    await click(page, '关闭 Agent 管理')
    await page.locator('.am-window').waitFor({ state: 'hidden' })
    await page.evaluate(() => window.testChange({ approval: true }))
    await page.getByText('当前没有待审批的请求').waitFor()
  }
)

const sensitive = /private-gateway\.invalid|secret-fixture-key/
async function changeClaude(page, props) {
  await page.evaluate((props) => {
    const agent = window.testState.agents.find((a) => a.kind === 'claude')
    const privateValue = 'https://private-gateway.invalid/v1?token=secret-fixture-key'
    Object.assign(agent, {
      status: 'localOnly',
      canDelegate: false,
      version: '2.1.197',
      features: ['start', 'cancel'],
      workspace: undefined,
      claudeGatewayUrl: privateValue,
      claudeGatewayToken: 'secret-fixture-key',
      ...props,
    })
    window.testState.runs = [
      {
        runId: 'claude-auth',
        agentRef: agent.agentRef,
        label: agent.label,
        entry: 'local',
        source: '本机试运行',
        state: 'authRequired',
        at: Date.now(),
        error: privateValue,
        answer: privateValue,
      },
    ]
    window.testChange({})
  }, props)
}
test(
  'Agent 设置 · Claude 网关配置优先级和程序网络代理分开展示，窄屏表单可操作',
  { skip },
  async (t) => {
    const page = await fixture(t)
    const detail = page.locator('.am-detail')
    const sheet = page.locator('.am-sheet')
    assert.doesNotMatch(await detail.innerText(), /官方 OAuth|模型服务/)
    await page.setViewportSize({ width: 390, height: 568 })
    await click(page, '添加 Agent')
    await sheet.getByText('Claude Code', { exact: true }).click()
    assert.match(
      await sheet.innerText(),
      /优先使用 CoWork 启动环境.*其次.*用户级 settings\.json.*无需官方 OAuth 登录.*未配置网关时才使用官方服务/
    )
    assert.match(await sheet.innerText(), /仅改变程序的联网方式，不切换模型网关/)
    const proxy = sheet.getByRole('radio', { name: '自动检测' })
    await proxy.check()
    assert.ok(await proxy.isChecked())
    await sheet.getByLabel('Agent 名称').fill('Claude 工作助手')
    const body = sheet.locator('.am-body')
    await body.evaluate((el) => (el.scrollTop = el.scrollHeight))
    const hint = await sheet.locator('.am-hint').boundingBox()
    assert.ok(hint.y + hint.height <= (await sheet.locator('.am-bottom').boundingBox()).y)
    assert.ok(await body.evaluate((el) => el.scrollWidth <= el.clientWidth))
    await shot(page, 'claude-add-narrow')
    await click(page, '取消')
    await page.locator('.am-list button').filter({ hasText: 'Claude Code' }).click()
    await detail.getByText('模型服务', { exact: true }).waitFor()
    assert.equal(
      await detail.locator('dt').filter({ hasText: '模型服务' }).locator('+ dd').innerText(),
      '待检测'
    )
    await changeClaude(page, { claudeRoute: 'invalid' })
    await detail.getByText('网关配置不可用', { exact: true }).waitFor()
    assert.match(
      await detail.innerText(),
      /不会改用官方服务.*ANTHROPIC_BASE_URL.*同一处.*ANTHROPIC_AUTH_TOKEN.*ANTHROPIC_API_KEY/
    )
    assert.equal(await detail.getByRole('button', { name: '试运行' }).isDisabled(), true)
    assert.equal(await detail.getByRole('button', { name: '测试连接' }).isEnabled(), true)
    assert.ok(await page.locator('.am-scroll').evaluate((el) => el.scrollWidth <= el.clientWidth))
    await click(page, '编辑')
    await sheet.getByText(/重新测试连接并重新授权/).waitFor()
    assert.doesNotMatch(await sheet.innerHTML(), sensitive)
    await click(page, '取消')
    await detail.getByRole('button', { name: '执行记录' }).click()
    assert.match(await detail.innerText(), /不会改用官方服务/)
    assert.doesNotMatch(await detail.innerHTML(), sensitive)
  }
)

test(
  'Agent 设置 · Claude 网关需核验程序，不要求官方登录或工作区，路由变更使试运行失效',
  { skip },
  async (t) => {
    const page = await fixture(t)
    const detail = page.locator('.am-detail')
    const sheet = page.locator('.am-sheet')
    const trial = detail.getByRole('button', { name: '试运行' })
    await changeClaude(page, { claudeRoute: 'gateway', claudeGatewayReady: false })
    await page.locator('.am-list button').filter({ hasText: 'Claude Code' }).click()
    await detail.getByText(/不能使用网关凭据/).waitFor()
    assert.equal(await trial.isDisabled(), true)
    await changeClaude(page, { claudeRoute: 'gateway', claudeGatewayReady: true })
    await detail.getByText(/无需官方 OAuth 登录/).waitFor()
    assert.match(await detail.innerText(), /第三方网关[\s\S]*网络代理[\s\S]*手动代理/)
    assert.match(await detail.innerText(), /切换模型服务或更换凭据后.*重新授权/)
    assert.doesNotMatch(await detail.innerHTML(), sensitive)
    await trial.scrollIntoViewIfNeeded()
    await shot(page, 'claude-gateway')
    await detail.getByRole('button', { name: '执行记录' }).click()
    assert.match(await detail.innerText(), /核对本机第三方网关.*无需官方 OAuth 登录/)
    assert.doesNotMatch(await detail.innerHTML(), sensitive)
    await detail.getByRole('button', { name: '概览' }).click()
    await trial.click()
    await sheet.getByText(/本机配置的第三方网关/).waitFor()
    assert.doesNotMatch(await sheet.innerHTML(), sensitive)
    await sheet.locator('textarea').fill('尚未提交的文字')
    await changeClaude(page, { claudeRoute: 'oauth', claudeGatewayReady: undefined })
    await sheet.getByText('配置已变化', { exact: true }).waitFor()
    assert.equal(await sheet.locator('textarea').count(), 0)
    assert.ok(!(await page.evaluate(() => window.testCalls.some((c) => c.op === 'trial'))))
    await click(page, '关闭对话框')
    await detail.getByText('Claude 官方服务（OAuth）', { exact: true }).waitFor()
    await trial.click()
    await sheet.getByText(/发送至 Claude 官方服务/).waitFor()
    await click(page, '取消')
    await detail.getByRole('button', { name: '执行记录' }).click()
    assert.match(await detail.innerText(), /通过官方 OAuth 登录.*测试连接/)
    assert.doesNotMatch(await detail.innerHTML(), sensitive)
  }
)

test('Agent 工作区 · 目录按钮紧跟标签，选择后长路径换行且按钮保持靠前', { skip }, async (t) => {
  const page = await fixture(t, true)
  await page.setViewportSize({ width: 1080, height: 742 })
  await page.evaluate(() => {
    delete window.testState.agents[2].workspace
    window.testChange({})
  })
  await rowFor(page, 'DeepSeek Harness').locator('.am-instance').click()
  const detail = page.locator('.am-detail')
  const row = detail.locator('dd.am-line')
  const checkPosition = async (label, text) => {
    const button = row.getByRole('button', { name: label, exact: true })
    const value = row.getByText(text, { exact: true })
    await value.waitFor()
    const bounds = await row.boundingBox()
    const action = await button.boundingBox()
    const path = await value.boundingBox()
    assert.ok(Math.abs(action.x - bounds.x) < 1)
    assert.ok(path.x > action.x + action.width && path.x - action.x - action.width <= 12)
    assert.ok(path.x + path.width <= bounds.x + bounds.width + 1)
    assert.ok(Math.abs(action.y - path.y) < 8)
  }
  await checkPosition('选择目录', '尚未选择')
  await shot(page, 'directory-empty')
  await click(page, '选择目录')
  await page.getByText('确认工作区', { exact: true }).waitFor()
  assert.deepEqual(await last(page), { op: 'choose', target: 'workspace' })
  await click(page, '取消')
  const project = '/demo/' + 'workspace-'.repeat(9) + 'project'
  await page.evaluate((path) => {
    window.testState.agents[2].workspace = path
    window.testChange({})
  }, project)
  await page.setViewportSize({ width: 390, height: 630 })
  await checkPosition('更换', project)
  await shot(page, 'directory-selected')
})

test(
  'Agent 设置 · 内置实例只停用，DeepSeek 使用已选工作区，未验证的目标不授权也不参与批量检测',
  { skip },
  async (t) => {
    const page = await fixture(t)
    const detail = page.locator('.am-detail')
    const trial = detail.getByRole('button', { name: '试运行' })
    assert.equal(await detail.getByText('移除').count(), 0)
    await page.evaluate(() => {
      const [, cli, dsh, , remote] = window.testState.agents
      delete dsh.workspace
      remote.remote.status = 'pending'
      cli.canDelegate = false
      window.testChange({})
    })
    await page.locator('.am-list button').filter({ hasText: 'DeepSeek' }).click()
    await detail.getByText('试运行前请在上方', { exact: false }).waitFor()
    assert.equal(await trial.isDisabled(), true)
    assert.equal(await detail.getByText('移除').count(), 0)
    await page.evaluate(() => {
      window.testState.agents[2].workspace = '/demo/dsh'
      window.testChange({})
    })
    await trial.click()
    await page.getByText('将在选定的 DeepSeek 项目中试运行，启动前需再次确认目录。').waitFor()
    await click(page, '取消')
    await page.locator('.am-list button').filter({ hasText: '远程分析' }).click()
    await detail.getByText('待验证').waitFor()
    assert.equal(await trial.isEnabled(), true)
    assert.equal(await detail.getByRole('button', { name: '测试连接' }).isDisabled(), true)
    await click(page, '全部检测')
    assert.equal(await page.locator('.am-sheet').getByText('远程分析').count(), 0)
    await click(page, '取消')
    await click(page, '手机权限')
    await page.getByText('暂无可分配的 Agent').waitFor()
    await click(page, '群工具')
    await click(page, '管理工具')
    assert.equal(await page.locator('.am-choice').filter({ hasText: '远程分析' }).count(), 0)
    await page.evaluate(() => {
      window.testState.groups[0].revision++
      window.testChange({})
    })
    await page.getByText('配置已变化').waitFor()
    assert.equal(await page.getByRole('button', { name: '保存工具' }).count(), 0)
  }
)

test('内置助手复检期间禁用重复操作，记录仅显示固定错误说明', { skip }, async (t) => {
  const page = await fixture(t)
  const detail = page.locator('.am-detail')
  await detail.getByText(/下次启动时会自动复检/).waitFor()
  await page.evaluate(() => {
    Object.assign(window.testState.agents[0], { status: 'checking', canDelegate: false })
    window.testChange({})
  })
  await detail.getByText(/正在核对程序和连接/).waitFor()
  assert.equal(await detail.getByRole('button', { name: '测试连接' }).isDisabled(), true)
  await page.evaluate(() => {
    Object.assign(window.testState.agents[0], { status: 'handshakeFailed', retrying: true })
    window.testState.runs = ['CODEX_LOGIN', 'CODEX_TIMEOUT', 'unknown-private-detail'].map(
      (error, i) => ({
        runId: 'sample-' + i,
        agentRef: 'codex',
        label: 'Codex',
        entry: 'group',
        source: '样例群',
        state: 'failed',
        at: Date.now(),
        error,
      })
    )
    window.testChange({})
  })
  await detail.getByText(/稍后会自动重试/).waitFor()
  await click(page.getByRole('navigation', { name: '助手与任务' }), '执行记录')
  await page.getByText(/登录已失效/).waitFor()
  await page.getByText(/响应超时/).waitFor()
  await page.getByText(/操作未完成，请检查连接和授权/).waitFor()
  assert.doesNotMatch(await page.locator('body').innerText(), /unknown-private-detail/)
})

test('独立 Codex 展示本机验证进度，暂停执行时禁止试跑和新接入', { skip }, async (t) => {
  const page = await fixture(t)
  await page.evaluate(() => {
    Object.assign(window.testState.agents[0], {
      source: 'cli',
      label: 'Codex CLI',
      status: 'localOnly',
      features: ['start', 'cancel'],
      canDelegate: false,
      qualification: { text: false, stop: false },
    })
    window.testChange({})
  })
  const detail = page.locator('.am-detail')
  await detail.getByText(/收到完整回答/).waitFor()
  for (const [stop, step] of [
    [false, /在执行记录中停止/],
    [true, /请再次测试连接/],
  ]) {
    await page.evaluate((stop) => {
      window.testState.agents[0].qualification = { text: true, stop }
      window.testChange({})
    }, stop)
    await detail.getByText(step).waitFor()
  }
  await page.evaluate(() => {
    const a = window.testState.agents[0]
    a.canDelegate = true
    a.status = 'ready'
    a.qualification.project = false
    window.testChange({})
  })
  await click(page, '开启项目模式')
  assert.deepEqual(await last(page), {
    op: 'projectMode',
    agentRef: 'codex',
    revision: 1,
    enabled: true,
  })
  await page.evaluate(() => {
    window.testState.agents[0].qualification.project = true
    window.testChange({})
  })
  await detail.getByText(/手机任务由发起设备审批/).waitFor()
  await click(page, '切换为仅文字')
  assert.equal((await last(page)).enabled, false)
  await page.evaluate(() => {
    window.testState.rollout = { programs: false, writes: false, phone: false }
    window.testChange({})
  })
  await detail.getByText(/独立程序已暂停/).waitFor()
  for (const name of ['试运行', '测试连接', '编辑']) {
    assert.equal(await detail.getByRole('button', { name, exact: true }).isDisabled(), true)
  }
  await click(page, '添加 Agent')
  await page.getByLabel('服务域名或 Agent Card 完整地址').waitFor()
  assert.equal(await page.getByText('本机程序', { exact: true }).count(), 0)
})

const rowFor = (page, label) => page.locator('.am-instance-row').filter({ hasText: label })
const editProxy = (page, label) =>
  rowFor(page, label)
    .getByRole('button', { name: /的网络代理/ })
    .click()
const mode = (page, name) => page.getByRole('radio', { name, exact: true }).check()
const announceApproval = (page) =>
  page.evaluate(() => {
    window.testState.approvals.push({
      action: 'outboundText',
      approvalId: 'approval-' + window.testState.approvals.length,
      runId: 'job',
      agentRef: 'remote',
      label: '远程分析',
      source: '本机试运行',
      destination: 'https://test.example',
      text: '检查审批',
      expires: Date.now() + 90000,
    })
    window.testChange({ approval: true })
  })
test('Agent 内嵌页 · 列表与详情、群工具、手机配对、审批和记录共用主工作区', { skip }, async (t) => {
  const page = await fixture(t, true)
  await page.setViewportSize({ width: 1080, height: 742 })
  const main = page.locator('.am-workspace')
  assert.equal(await page.locator('.am-top, .am-window, .am-layout nav').count(), 0)
  assert.equal(await main.getByRole('button', { name: '添加 Agent' }).count(), 1)
  assert.equal(await main.locator('.am-instance').count(), 5)
  assert.equal(await main.locator('.am-proxy-chip').count(), 5)
  await shot(page, 'workspace-instances')
  const search = main.getByRole('searchbox', { name: '筛选 Agent' })
  await search.fill('claude code')
  assert.equal(await main.locator('.am-instance').count(), 1)
  assert.ok(await rowFor(page, 'Claude Code').isVisible())
  await search.clear()
  assert.equal(await main.locator('.am-instance').count(), 5)
  await rowFor(page, 'Claude Code').locator('.am-instance').click()
  await page.locator('.am-detail').waitFor()
  assert.equal(await main.locator('.am-instances').count(), 0)
  await click(page, '返回 Agent 管理')
  await click(page, '群工具')
  await page.waitForFunction(() => window.testTab === 'groups')
  await page.getByRole('button', { name: '管理工具' }).waitFor()
  await click(page, '已接入 5')
  await page.evaluate(() => window.openAgentManager('phone'))
  await main.getByRole('heading', { name: '手机与权限' }).waitFor()
  await page.locator('#pair').click()
  assert.ok(await page.evaluate(() => window.paired && window.testTab === 'phone'))
  await announceApproval(page)
  await page.waitForFunction(() => window.testTab === 'approvals' && window.testPending === 1)
  await click(page, '仅本次允许')
  await page.waitForFunction(() => window.testPending === 0)
  await page.evaluate(() => window.openAgentManager('runs'))
  await page.getByText('查看回复').waitFor()
  await page.evaluate(() => window.closeAgentManager())
  await main.waitFor({ state: 'detached' })
  assert.equal(await page.evaluate(() => window.testTab), undefined)
})

test(
  '逐实例代理 · 编辑仅提交规范地址与登记修订，支持内置 SOCKS 并阻止第三方越界',
  { skip },
  async (t) => {
    const page = await fixture(t, true)
    const sheet = page.locator('.am-sheet')
    const addr = sheet.getByLabel('代理地址', { exact: true })
    const save = sheet.getByRole('button', { name: '保存代理' })
    await page.setViewportSize({ width: 1080, height: 742 })
    await editProxy(page, 'Claude Code')
    await sheet.getByText(/模型网关保持不变/).waitFor()
    assert.equal(await save.isDisabled(), true)
    await shot(page, 'workspace-proxy')
    for (const value of [
      '0',
      '65536',
      'http://localhost:3000/private',
      'https://test:secret@example.org:443',
      'socks5://127.0.0.1:7897',
    ]) {
      await addr.fill(value)
      assert.equal(await save.isEnabled(), false)
    }
    await addr.fill('8877')
    await sheet.getByText('将使用 http://127.0.0.1:8877').waitFor()
    await save.click()
    assert.deepEqual(await last(page), {
      op: 'setProxy',
      agentRef: 'claude',
      revision: 1,
      proxy: { mode: 'manual', address: 'http://127.0.0.1:8877' },
    })
    await rowFor(page, 'Claude Code').getByText('待检测').waitFor()
    await rowFor(page, 'Codex').getByText('自动检测').waitFor()
    await editProxy(page, 'Codex')
    await mode(page, '手动代理')
    await addr.fill('socks5://localhost:456')
    await save.click()
    assert.deepEqual(await last(page), {
      op: 'setProxy',
      agentRef: 'codex',
      revision: 1,
      proxy: { mode: 'manual', address: 'socks5://localhost:456' },
    })
    await editProxy(page, 'DeepSeek')
    await mode(page, '手动代理')
    await addr.fill('socks4://localhost:456')
    assert.equal(await save.isEnabled(), false)
    await click(page, '取消')
    await editProxy(page, '远程分析')
    await mode(page, '手动代理')
    await addr.fill('socks5://localhost:456')
    assert.equal(await save.isEnabled(), false)
    await mode(page, '自动检测')
    await save.click()
    assert.deepEqual(await last(page), {
      op: 'setProxy',
      agentRef: 'remote',
      revision: 1,
      proxy: { mode: 'auto' },
    })
    await rowFor(page, '远程分析').getByText('待验证').click()
    await page.getByText('请先试运行，验证凭据和服务能力。').waitFor()
    assert.ok(await page.getByRole('button', { name: '试运行' }).isEnabled())
    assert.ok(await page.getByRole('button', { name: '测试连接' }).isDisabled())
    await click(page, '返回 Agent 管理')
    await editProxy(page, 'Claude Code')
    await mode(page, '直连')
    await page.evaluate(() => {
      window.testState.agents[1].revision++
      window.testChange({})
    })
    await sheet.getByText('配置已变化').waitFor()
    assert.equal(await save.count(), 0)
  }
)

test('内置程序自动代理仅预览来源与规范地址，不展示认证信息或写入设置', { skip }, async (t) => {
  const page = await fixture(t, true)
  const heading = page.locator('.am-workspace > .am-heading')
  const drag = () => heading.evaluate(dragRegion)
  assert.equal(await drag(), 'drag')
  await page.evaluate(() => {
    window.proxyQueries = []
    window.desk.agentProxy = async (agent, automatic) => {
      window.proxyQueries.push({ agent, automatic })
      return agent === 'codex'
        ? { enabled: true, source: 'codex', address: 'http://127.0.0.1:7891' }
        : {
            enabled: true,
            source: 'system',
            address: 'https://operator:fake-secret@localhost:9010',
          }
    }
  })
  await editProxy(page, 'Codex')
  const sheet = page.locator('.am-sheet')
  await sheet.getByText('Codex 配置 · http://127.0.0.1:7891').waitFor()
  assert.equal(await drag(), 'no-drag')
  await mode(page, '直连')
  assert.equal(await sheet.getByText(/7891/).count(), 0)
  await click(page, '取消')
  await editProxy(page, 'DeepSeek')
  await mode(page, '自动检测')
  await sheet.getByText(/无法识别代理/).waitFor()
  assert.doesNotMatch(await sheet.innerHTML(), /operator|fake-secret/)
  await click(page, '取消')
  await editProxy(page, 'Claude Code')
  await mode(page, '自动检测')
  await click(page, '取消')
  assert.deepEqual(await page.evaluate(() => window.proxyQueries), [
    { agent: 'codex', automatic: true },
    { agent: 'dsh', automatic: true },
  ])
  assert.deepEqual(await page.evaluate(() => window.testCalls), [])
  assert.equal(await drag(), 'drag')
  await page.evaluate(() => {
    document.body.appendChild(document.createElement('div')).className = 'overlay'
  })
  assert.equal(await drag(), 'no-drag')
})

test('旧 CLI 网络设置需明确确认，窄屏保存代理后必须复测', { skip }, async (t) => {
  const page = await fixture(t, true)
  await page.setViewportSize({ width: 390, height: 568 })
  await page.evaluate(() => {
    Object.assign(window.testState.agents[1], {
      networkRef: 'codex',
      proxy: undefined,
      qualification: { text: true, stop: true, project: false },
    })
    window.testChange({})
  })
  const row = rowFor(page, 'Claude Code')
  await row.getByText('待确认代理').waitFor()
  assert.ok(await page.locator('.am-scroll').evaluate((el) => el.scrollWidth <= el.clientWidth))
  await click(page, '全部检测')
  assert.equal(await page.locator('.am-sheet').getByText('Claude Code').count(), 0)
  await click(page, '取消')
  await row.locator('.am-instance').click()
  const detail = page.locator('.am-detail')
  assert.ok(await page.locator('.am-scroll').evaluate((el) => el.scrollWidth <= el.clientWidth))
  await shot(page, 'workspace-detail-narrow')
  for (const name of ['测试连接', '试运行']) {
    assert.ok(await detail.getByRole('button', { name }).isDisabled())
  }
  assert.equal(await detail.getByText('开启项目模式').count(), 0)
  await detail.locator('.am-proxy-chip').click()
  const sheet = page.locator('.am-sheet')
  assert.equal(await sheet.locator('input:checked').count(), 0)
  assert.ok(await sheet.getByRole('button', { name: '保存代理' }).isDisabled())
  await mode(page, '手动代理')
  await sheet.getByLabel('代理地址', { exact: true }).fill('7890')
  await shot(page, 'workspace-proxy-narrow')
  await sheet.locator('.am-body').evaluate((el) => (el.scrollTop = el.scrollHeight))
  const hint = await sheet.locator('.am-hint').boundingBox()
  assert.ok(hint.y + hint.height <= (await sheet.locator('.am-bottom').boundingBox()).y)
  await mode(page, '直连')
  await click(page, '保存代理')
  assert.deepEqual(await last(page), {
    op: 'setProxy',
    agentRef: 'claude',
    revision: 1,
    proxy: { mode: 'off' },
  })
  assert.ok(await detail.getByRole('button', { name: '测试连接' }).isEnabled())
  assert.ok(await detail.getByRole('button', { name: '试运行' }).isDisabled())
})

test('审批提醒只更新计数，保留代理设置和新增 Agent 表单中的输入', { skip }, async (t) => {
  const page = await fixture(t, true)
  const sheet = page.locator('.am-sheet')
  await editProxy(page, 'Claude Code')
  const addr = sheet.getByLabel('代理地址', { exact: true })
  await addr.fill('9080')
  await announceApproval(page)
  await sheet.getByText('待我审批 1').waitFor()
  assert.equal(await addr.inputValue(), '9080')
  assert.equal(await page.evaluate(() => window.testPending), 1)
  await click(page, '取消')
  await addCustomAgent(page)
  const domain = sheet.getByLabel('服务域名或 Agent Card 完整地址')
  await domain.fill('example.test')
  await announceApproval(page)
  await sheet.getByText('待我审批 2').waitFor()
  assert.equal(await domain.inputValue(), 'example.test')
  assert.equal(await page.evaluate(() => window.testPending), 2)
  assert.equal(await page.evaluate(() => window.testTab), 'agents')
  assert.deepEqual(await page.evaluate(() => window.testCalls), [])
  await click(page, '取消')
  await page.evaluate(() => window.openAgentManager('approvals'))
  await page.waitForFunction(() => window.testTab === 'approvals' && window.testPending === 2)
  assert.equal(await page.getByRole('button', { name: '仅本次允许' }).count(), 2)
})

test('添加 Agent · A2A 发现、保存绑定同一代理，更改时清除卡片和凭据', { skip }, async (t) => {
  const page = await fixture(t, true)
  await addCustomAgent(page)
  const sheet = page.locator('.am-sheet')
  await sheet.getByLabel('服务域名或 Agent Card 完整地址').fill('demo.example')
  await mode(page, '手动代理')
  await sheet.getByLabel('代理地址', { exact: true }).fill('8899')
  await click(page, '读取 Agent Card')
  assert.deepEqual(await last(page), {
    op: 'discover',
    address: 'demo.example',
    proxy: { mode: 'manual', address: 'http://127.0.0.1:8899' },
  })
  await sheet.getByLabel('Bearer 凭据').fill('one-time-secret')
  await mode(page, '自动检测')
  await sheet.getByText(/按目标服务的系统代理设置连接/).waitFor()
  assert.doesNotMatch(await sheet.innerText(), /本机环境/)
  assert.equal(await sheet.locator('input[type=password]').count(), 0)
  await click(page, '读取 Agent Card')
  assert.deepEqual((await last(page)).proxy, { mode: 'auto' })
  assert.equal(await sheet.getByLabel('Bearer 凭据').inputValue(), '')
  await sheet.getByLabel('凭据别名').fill('甲')
  await sheet.getByLabel('Bearer 凭据').fill('example')
  await click(page, '确认添加')
  assert.equal((await last(page)).op, 'saveRemote')
  assert.deepEqual((await last(page)).proxy, { mode: 'auto' })
})

test('AI 工具 · 本机、桌面和云端统一筛选，批量检测只处理已启用的连接', { skip }, async (t) => {
  const page = await fixture(t, 'tools')
  await page.getByRole('button', { name: '已接入 6', exact: true }).waitFor()
  await shot(page, 'tools-overview')
  const filter = page.getByRole('searchbox', { name: '筛选 AI 工具' })
  await filter.fill('kimi-k2.5')
  assert.equal(await page.locator('.am-instance').count(), 1)
  await rowFor(page, 'Kimi').locator('.am-instance').click()
  await page.getByText('模型 ID', { exact: true }).waitFor()
  await click(page, '编辑连接')
  assert.equal(await page.getByLabel('API Key', { exact: true }).inputValue(), '')
  assert.ok(await page.getByRole('button', { name: '保存连接' }).isEnabled())
  await click(page, '取消')
  await click(page, '返回 AI 工具')
  await rowFor(page, 'WorkBuddy').locator('.am-instance').click()
  await page.getByText('已连接 · 未接单', { exact: true }).waitFor()
  await page.evaluate(() => {
    window.toolCatalog.desktops[1].connected = false
  })
  await click(page, '刷新状态')
  await page.locator('.am-detail').getByText('待连接').first().waitFor()
  await click(page, '返回 AI 工具')
  await page.getByRole('button', { name: '已接入 5', exact: true }).waitFor()
  await click(page, '全部检测')
  const sheet = page.locator('.am-sheet')
  await sheet.getByText('WorkBuddy', { exact: true }).waitFor()
  assert.equal(await sheet.getByText('千问', { exact: true }).count(), 0)
  assert.deepEqual(
    await page.evaluate(() => window.toolCalls.filter((c) => c.op !== 'catalog')),
    []
  )
  await click(page, '开始检测')
  await sheet.getByText('连接检测结果').waitFor()
  await sheet.getByText('待连接', { exact: true }).waitFor()
  assert.deepEqual(await page.evaluate(() => window.toolCalls.filter((c) => c.op === 'test')), [
    { op: 'test', provider: 'kimi', revision: 'example' },
  ])
  await click(page, '完成')
})

test('AI 工具 · 品牌排序、桌面与 CLI 分流，配置后尚未连接不计入已接入', { skip }, async (t) => {
  const page = await fixture(t, 'tools')
  const sheet = page.locator('.am-sheet')
  await click(page, '添加 AI 工具')
  await sheet.getByText('WorkBuddy', { exact: true }).waitFor()
  await shot(page, 'tools-add')
  await page.setViewportSize({ width: 390, height: 680 })
  assert.ok(await sheet.evaluate((el) => el.scrollWidth <= el.clientWidth))
  assert.ok(await sheet.locator('.am-body').evaluate((el) => el.scrollWidth <= el.clientWidth))
  await page.setViewportSize({ width: 1120, height: 760 })
  assert.equal(await sheet.locator('.am-choice strong').first().innerText(), 'WorkBuddy')
  await sheet.getByText('Qoder', { exact: true }).click()
  await click(page, 'Qoder CLI ACP · --acp')
  await sheet.getByText(/选择 Qoder CLI/).waitFor()
  await click(page, '上一步')
  await sheet.getByText('千问', { exact: true }).click()
  await page.getByLabel('API Key', { exact: true }).fill('invalid value')
  assert.ok(await page.getByRole('button', { name: '保存连接' }).isDisabled())
  await click(page, '上一步')
  assert.deepEqual(
    await page.evaluate(() => window.toolCalls.filter((c) => c.op !== 'catalog')),
    []
  )
  await sheet.getByText('Qoder', { exact: true }).click()
  await click(page, '启用并复制配置')
  await page.locator('.am-detail').getByText('待连接').first().waitFor()
  await click(page, '返回 AI 工具')
  await page.getByRole('button', { name: '已接入 6', exact: true }).waitFor()
  await rowFor(page, 'Qoder').getByText('待连接').waitFor()
  assert.deepEqual(await page.evaluate(() => window.toolCalls.filter((c) => c.op !== 'catalog')), [
    { op: 'desktop', id: 'desk-qoder', enable: true },
  ])
})

test('AI 工具 · Codex 四项只读检查按实例显示，复检不沿用旧结果', { skip }, async (t) => {
  const page = await fixture(t, 'tools')
  await rowFor(page, 'Codex').locator('.am-instance').click()
  const panel = page.locator('.am-protection')
  await click(page, '运行自检')
  await panel.getByText('检查隔离工具及项目挂载', { exact: true }).last().waitFor()
  await panel.locator('summary').first().click()
  assert.equal(await panel.locator('.am-check').count(), 4)
  assert.equal(await panel.locator('.am-check').getByText('未检测').count(), 1)
  assert.equal(await panel.locator('.am-check').getByText('未通过').count(), 1)
  await shot(page, 'tools-codex')
  await page.evaluate(() => {
    const send = window.desk.projects
    window.desk.projects = async (c) =>
      c.op === 'diagnose' ? new Promise((resolve) => (window.respond = resolve)) : send(c)
  })
  await click(page, '重新检查')
  await panel.getByText('检查中…').waitFor()
  assert.equal(await panel.getByText('未通过').count(), 0)
  await page.evaluate(() =>
    window.respond({
      check: {
        files: true,
        network: true,
        history: true,
        temporary: true,
        at: Date.now(),
        platform: 'darwin',
      },
    })
  )
  await panel.getByText('全部通过').waitFor()
  await click(page, '返回 AI 工具')
  await rowFor(page, 'DeepSeek Harness').locator('.am-instance').click()
  assert.equal(await page.locator('.am-protection').count(), 0)
})

test('我的 Agent · 居中新建、嵌套群选择、分栏草稿和窄窗口', { skip }, async (t) => {
  const page = await fixture(t, 'projects')
  await page.addStyleTag({ content: '#entry {display:none} * {transition:none !important}' })
  await page.locator('.project-intro').waitFor()
  await shot(page, 'agent-empty')
  await click(page, '新建第一个 Agent')
  const modal = page.getByRole('dialog', { name: '新建 Agent', exact: true })
  const box = await modal.boundingBox()
  assert.ok(Math.abs(box.x + box.width / 2 - 540) < 2)
  assert.ok(Math.abs(box.y + box.height / 2 - 371) < 2)
  const field = modal.getByLabel('Agent 名称')
  await field.fill('文档助手')
  await shot(page, 'agent-create')
  const picker = modal.getByLabel('使用的 AI 工具')
  assert.ok((await picker.locator('option .am-mark').count()) > 1)
  await picker.click()
  await page.locator('.project-choice select:open').waitFor()
  await shot(page, 'agent-options')
  await page.keyboard.press('Escape')
  await click(page, '加入的群')
  const groups = page.getByRole('dialog', { name: '加入的群' })
  await groups.getByLabel('交易研发组').check()
  await page.keyboard.press('Escape')
  await groups.waitFor({ state: 'detached' })
  assert.equal(await field.inputValue(), '文档助手')
  await click(page, '加入的群')
  assert.equal(await groups.getByLabel('交易研发组').isChecked(), false)
  await click(page, '完成')
  await page.keyboard.press('Escape')
  await modal.waitFor({ state: 'detached' })
  await page.evaluate(() => {
    window.toolCatalog.projects = [
      ['文档助手', 'codex', '整理使用说明，更新项目文档'],
      ['设计助手', 'kimi', '梳理设计需求和交互细节'],
      ['代码审查', 'desk-workbuddy', '检查改动并整理评审意见'],
      ['数据分析', 'codex', ''],
    ].map(([name, tool, about], i) => ({
      id: 'example-' + i,
      revision: 'draft-' + i,
      root: '/demo/' + name,
      name,
      tool,
      about,
      avatar: '🤖',
      enabled: i !== 1,
      rooms: i === 1 ? [] : [{ room: 'team', active: true }],
    }))
    window.testChange({})
  })
  await page.getByText('名称与简介').waitFor()
  await shot(page, 'agent-list')
  await click(page, '搜索项目 Agent')
  await page.getByRole('searchbox', { name: '搜索项目 Agent' }).fill('代码审查')
  assert.equal(await page.locator('.project-entry').count(), 1)
  await click(page, '搜索项目 Agent')
  const newButton = await page.getByRole('button', { name: '新建 Agent' }).boundingBox()
  assert.ok(newButton.x + newButton.width > 1000)
  await click(page, '新建 Agent')
  await modal.waitFor()
  await field.fill('文档助手')
  await click(page, '加入的群')
  await groups.getByLabel('交易研发组').check()
  await click(page, '完成')
  await modal.getByText('该群已有同名的本机 Agent。').waitFor()
  await click(page, '取消')
  await click(page, '编辑 文档助手')
  const detail = page.getByRole('region', { name: 'Agent 详情' })
  await detail.getByLabel('Agent 名称').fill('待整理')
  await click(page, '编辑 设计助手')
  assert.equal(await detail.getByLabel('Agent 名称').inputValue(), '设计助手')
  await click(page, '编辑 文档助手')
  assert.equal(await detail.getByLabel('Agent 名称').inputValue(), '待整理')
  await shot(page, 'agent-detail')
  await click(page, '连接详情')
  await page.getByRole('dialog', { name: '连接详情' }).waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await detail.getByLabel('Agent 名称').inputValue(), '待整理')
  await page.setViewportSize({ width: 540, height: 590 })
  assert.ok(await page.locator('.project-rail h2').isHidden())
  await click(page, '编辑 设计助手')
  await click(page, '编辑 文档助手')
  const footer = await detail.getByRole('button', { name: '保存' }).boundingBox()
  assert.ok(footer.y > 0 && footer.y + footer.height <= 590)
  await shot(page, 'agent-detail-narrow')
  const fits = (scope) => scope.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)
  assert.ok(await fits(detail))
  assert.ok(await fits(detail.locator('.project-fields')))
  assert.ok(await detail.getByRole('button', { name: '保存' }).isEnabled())
  await click(page, '取消')
  await shot(page, 'agent-list-narrow')
  assert.ok(await fits(page.locator('.project-index')))
  await click(page, '编辑 文档助手')
  assert.equal(await detail.getByLabel('Agent 名称').inputValue(), '文档助手')
  assert.ok(await page.evaluate(() => window.toolCalls.every((c) => c.op === 'catalog')))
})
