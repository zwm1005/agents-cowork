// 只用内存中的项目和任务，在移动浏览器验证多助手导航。无需启动真实桌面或模型。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

async function openPhone(t, groups=false) {
  const { outputFiles } = await build({
    entryPoints: ['src/pwa/app.tsx'],
    bundle: true,
    write: false,
    minify: true,
    outdir: 'test-output',
    plugins: [
      {
        name: 'fixture',
        setup(b) {
          b.onLoad({ filter: /\/src\/pwa\/client\.ts$/ }, () => ({
            contents: `export const openLink = async () => ({client:window.fixture, account:'101'})
               export function logout() {}
               export function captureInvite() {}
               export function clearInvite() {}
               export function normalizeInvite(v) {return v}
               export function validInvite() {return false}`,
          }))
        },
      },
    ],
  })
  const browser = await chromium.launch({ channel: 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({
    viewport: { width: 320, height: 674 },
    isMobile: true,
    hasTouch: true,
    serviceWorkers: 'block',
  })
  page.setDefaultTimeout(6000)
  const assets = new Map(outputFiles.map((f) => [basename(f.path), Buffer.from(f.contents)]))
  assets.set('index.html', readFileSync('src/pwa/index.html'))
  assets.set('icon-180.png', readFileSync('src/pwa/icons/icon-180.png'))
  await page.route('**/*', (route) => {
    const key = basename(new URL(route.request().url()).pathname)
    const type = { js: 'text/javascript', css: 'text/css', png: 'image/png', html: 'text/html' }
    return assets.has(key)
      ? route.fulfill({ body: assets.get(key), contentType: type[key.split('.').at(-1)] })
      : route.abort()
  })
  await page.addInitScript((groups) => {
    // 老版本 Codex 记录没有 provider。刻意使用同名工作区和相同会话 ID。
    const projects = [
      { id: 'code', name: 'CoWork', directoryHint: 'client' },
      { id: 'deep', provider: 'dsh', name: 'CoWork', directoryHint: 'client' },
    ]
    const threads = projects.map(({ id, provider }, i) => ({
      project: id,
      provider,
      id: 'history',
      updated: Date.now() / 1000 + i,
      branch: 'main',
      title: i ? '完善手机端审批流程' : '检查工作区的配对权限',
    }))
    const control = { epoch: 'test', remote: ['code', 'deep'], readable: ['code', 'deep'] }
    window.fixture = {
      preferenceKey:'test-browser',now: Date.now,
      requests: [],
      updateJob(patch) {
        Object.assign(control.job, patch, { updated: Date.now() })
        if (patch.thread === 'branch') {
          threads.push({ ...threads[0], id: 'branch', title: '分支会话' })
        }
        window.dispatchEvent(new Event('online'))
      },
      access(mode) {
        control.remote = mode === 'run' ? ['code', 'deep'] : ['code']
        control.readable = mode === 'off' ? ['code'] : ['code', 'deep']
        control.epoch = mode
        control.job = undefined
      },
      async call(op, params) {
        this.requests.push({ op, params })
        switch (op) {
          case 'status':
            return { stage: 'bound' }
          case 'announce':
            if(params.action==='browse'){return {groups:[{key:'inbox',label:'讨论组'}]}}
            if(params.action==='history'){return {page:{members:['小白'],postKey:'post',agents:[{name:'文档助手',owner:'小白',key:'bot'}],active:[],lines:[{key:'m',by:'小白',text:'历史记录正文',at:Date.now()}]}}}
            if(params.action==='dispatch'){return {accepted:true}}
            if (params.action === 'destinations') {
              return {
                choices: [
                  { key: 'one', label: '设计组' },
                  { key: 'two', label: '验收组' },
                ],
              }
            }
            return { outcome: params.destination === 'two' ? 'noPeers' : 'published' }
          case 'snapshot':
            return structuredClone({
              posting:true,groups,
              projects: projects.filter((p) => control.readable.includes(p.id)),
              threads: threads.filter((t) => control.readable.includes(t.project)),
              control,
            })
          case 'history':
            return {
              turns: [
                {
                  id: 'turn',
                  messages: [
                    { user: false, text: params.thread === 'branch' ? '分支回复' : '历史回复' },
                  ],
                },
              ],
              next: null,
            }
          case 'submit':
            if (params.project === 'code') {
              control.job = {
                id: params.id,
                project: params.project,
                ...(params.forkFromJob
                  ? { forkedFrom: params.thread, forkFromJob: params.forkFromJob }
                  : { thread: params.thread }),
                state: 'starting',
                prompt: params.text,
                output: '',
                updated: Date.now(),
              }
              break
            }
            control.job = {
              ...params,
              provider: 'dsh',
              state: 'running',
              turn: 'active',
              prompt: params.text,
              output: '我会逐项检查本次改动。',
              updated: Date.now(),
            }
            break
          case 'stop':
            control.job.state = 'stopped'
            break
          case 'activity':
            break
          default:
            throw Error(op)
        }
        return structuredClone(control)
      },
    }
  },groups)
  await page.goto('https://cowork.invalid/index.html')
  return page
}

test(
  '群消息在窄屏隔离草稿，阻止私信语法，离线不清空',
  { skip: !existsSync('/Applications/Google Chrome.app') },
  async (t) => {
    const p = await openPhone(t)
    await p.getByRole('button', { name: /发群消息/ }).click()
    const picker = p.getByLabel('选择协作群')
    const field = p.getByLabel('群消息正文')
    const submit = p.getByRole('button', { name: '发送到群聊' })
    await picker.selectOption('one')
    await field.fill('@某人 检查')
    assert.ok(await submit.isDisabled())
    await field.fill('一起核对')
    await picker.selectOption('two')
    assert.equal(await field.inputValue(), '')
    await field.fill('消息二')
    await submit.click()
    await p.getByText(/文字已保留/).waitFor()
    assert.equal(await field.inputValue(), '消息二')
    await picker.selectOption('one')
    assert.equal(await field.inputValue(), '一起核对')
    await submit.click()
    await p.getByText('已发给在线成员。').waitFor()
    assert.equal(await field.inputValue(), '')
  }
)
test(
  '手机多助手 · 筛选、同名项目续聊、停止与草稿隔离',
  {
    skip: !existsSync('/Applications/Google Chrome.app'),
  },
  async (t) => {
    const page = await openPhone(t)
    const button = (name) => page.getByRole('button', { name, exact: true })
    const tap = (name) => button(name).click()
    const rows = page.locator('.row')
    const editor = page.getByLabel('发给 DeepSeek Harness')
    await rows.first().waitFor()
    assert.equal(await rows.count(), 2)
    const codex = rows.getByRole('img', { name: 'Codex' })
    const deepseek = rows.getByRole('img', { name: 'DeepSeek Harness' })
    assert.equal(await codex.locator('linearGradient stop').count(), 3)
    assert.equal(await deepseek.locator('path').getAttribute('fill'), '#4D6BFE')
    assert.equal(await button('Codex').locator('svg').getAttribute('aria-hidden'), 'true')
    assert.ok(
      await page.locator('.assistant-filter').evaluate((el) => el.scrollWidth <= el.clientWidth)
    )
    await tap('DeepSeek Harness')
    assert.equal(await rows.count(), 1)
    await tap('最近会话')
    assert.equal(await rows.count(), 1)
    assert.match(await rows.innerText(), /完善手机端审批流程/)
    await rows.click()
    await page.getByText('历史回复').waitFor()
    assert.equal(await page.locator('.speaker').innerText(), 'DeepSeek Harness')
    await editor.fill('续聊草稿')
    await tap('返回')
    await tap('Codex')
    await rows.click()
    await page.getByText('历史回复').waitFor()
    assert.equal(await page.getByLabel('发给 Codex').inputValue(), '')
    assert.equal(await page.locator('.speaker').innerText(), 'Codex')
    await tap('返回')
    await tap('工作区')
    await tap('DeepSeek Harness')
    await rows.click()
    await rows.click()
    assert.equal(await editor.inputValue(), '续聊草稿')
    await tap('发送')
    await button('停止任务').waitFor()
    assert.match(await page.locator('.task-speaker').innerText(), /DeepSeek Harness/)
    assert.equal(await button('引导').count(), 0)
    await editor.fill('完成后再发')
    await editor.press('Control+Enter')
    assert.ok(await button('发送').isDisabled())
    await tap('停止任务')
    await page.getByText('任务已停止', { exact: true }).waitFor()
    assert.equal(await editor.inputValue(), '完成后再发')
    await tap('返回')
    await tap('新建会话')
    assert.equal(await editor.inputValue(), '')
    await editor.fill('创建新会话')
    await tap('发送')
    await button('停止任务').waitFor()
    const calls = await page.evaluate(() =>
      window.fixture.requests.filter((r) => ['steer', 'submit'].includes(r.op))
    )
    assert.deepEqual(
      calls.map(({ op, params }) => [op, params.project, params.thread]),
      [
        ['submit', 'deep', 'history'],
        ['submit', 'deep', undefined],
      ]
    )
  }
)

test(
  '手机多助手 · 仅查看、撤权清空当前历史与草稿、重新授权',
  {
    skip: !existsSync('/Applications/Google Chrome.app'),
  },
  async (t) => {
    const page = await openPhone(t)
    const tap = (name) => page.getByRole('button', { name, exact: true }).click()
    const access = (mode) =>
      page.evaluate((level) => {
        window.fixture.access(level)
        window.dispatchEvent(new Event('online'))
      }, mode)
    const editor = page.getByLabel('发给 DeepSeek Harness')
    const rows = page.locator('.row')
    await tap('最近会话')
    await tap('DeepSeek Harness')
    await rows.click()
    await page.getByText('历史回复').waitFor()
    await editor.fill('旧授权草稿')
    await access('read')
    await page.locator('.remote-locked').click()
    await page.getByText(/在 DeepSeek Harness 下为这个工作区/).waitFor()
    await tap('关闭')
    assert.equal(await editor.count(), 0)
    await access('off')
    await page.getByText(/此工作区已不可访问/).waitFor()
    assert.equal(await page.getByText('历史回复').count(), 0)
    assert.equal(await page.locator('.assistant-filter').count(), 0)
    assert.equal(await rows.count(), 1)
    assert.match(await rows.innerText(), /检查工作区的配对权限/)
    await page.evaluate(() => window.fixture.access('run'))
    await tap('同步')
    await tap('DeepSeek Harness')
    await rows.click()
    await page.getByText('历史回复').waitFor()
    assert.equal(await editor.inputValue(), '')
  }
)

async function blockedPhone(t) {
  const page = await openPhone(t)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const tap = (name) => button(name).click()
  const job = (patch) => page.evaluate((p) => window.fixture.updateJob(p), patch)
  const requests = () =>
    page.evaluate(() =>
      window.fixture.requests.filter((r) => r.op === 'submit').map((r) => r.params)
    )
  const editor = page.getByLabel('发给 Codex')
  await tap('最近会话')
  await tap('Codex')
  await page.locator('.row').click()
  await page.getByText('历史回复').waitFor()
  await editor.fill('继续上次讨论')
  await tap('发送')
  await button('停止任务').waitFor()
  return { page, job, requests, editor, tap, button }
}

const mobile = { skip: !existsSync('/Applications/Google Chrome.app') }

test(
  '手机 Codex · 占用后手动重试生成新编号，保留下一条草稿，执行中和送达未知不提供分支',
  mobile,
  async (t) => {
    const { page, job, requests, editor, tap, button } = await blockedPhone(t)
    await editor.fill('下一条草稿')
    await job({ state: 'failed', error: 'thread_busy' })
    await button('重试原消息').waitFor()
    assert.equal(await editor.inputValue(), '下一条草稿')
    assert.equal(await button('带上下文继续').count(), 0)
    assert.equal((await requests()).length, 1)
    await tap('重试原消息')
    await button('停止任务').waitFor()
    const [first, second] = await requests()
    assert.equal(second.text, '继续上次讨论')
    assert.equal(second.thread, 'history')
    assert.notEqual(first.id, second.id)
    assert.equal(await editor.inputValue(), '下一条草稿')
    await job({ state: 'failed', error: 'thread_active', canFork: true })
    await page.getByText(/有任务正在执行/).waitFor()
    assert.equal(await button('带上下文继续').count(), 0)
    assert.equal(await button('新建会话').count(), 0)
    await tap('重试原消息')
    await button('停止任务').waitFor()
    await job({ state: 'failed', error: 'delivery_unknown' })
    await page.getByText(/不要直接重发/).waitFor()
    assert.equal(await page.locator('.thread-recovery').count(), 0)
    assert.equal((await requests()).length, 3)
  }
)

test(
  '手机 Codex · 用户选择带上下文继续后才建分支，分支与原会话草稿和续聊目标相互隔离',
  mobile,
  async (t) => {
    const { page, job, requests, editor, tap, button } = await blockedPhone(t)
    await editor.fill('留在原会话')
    await job({ state: 'failed', error: 'thread_busy', busyReason: 'not_loaded', canFork: true })
    await page.getByText(/共享服务没有打开这条会话/).waitFor()
    await page.getByText(/共用工作目录/).waitFor()
    assert.equal((await requests()).length, 1)
    await tap('带上下文继续')
    await page.getByText('正在创建分支').waitFor()
    const [first, second] = await requests()
    assert.equal(second.text, first.text)
    assert.equal(second.forkFromJob, first.id)
    assert.notEqual(second.id, first.id)
    assert.equal(second.thread, 'history')
    assert.equal(await editor.inputValue(), '')
    await editor.fill('只给新分支')
    await job({ thread: 'branch', state: 'running', turn: 'turn' })
    await page.getByText('分支会话', { exact: true }).waitFor()
    assert.equal(await editor.inputValue(), '只给新分支')
    await job({ state: 'completed' })
    await page.getByText('分支回复').waitFor()
    assert.equal(await editor.inputValue(), '只给新分支')
    await tap('返回原会话')
    await page.getByText('历史回复').waitFor()
    assert.equal(await editor.inputValue(), '留在原会话')
    await tap('返回')
    await page.locator('.row').filter({ hasText: '分支会话' }).click()
    await page.getByText('分支回复').waitFor()
    assert.equal(await editor.inputValue(), '只给新分支')
    await tap('发送')
    await button('停止任务').waitFor()
    const third = (await requests())[2]
    assert.equal(third.thread, 'branch')
    assert.equal(third.text, '只给新分支')
    assert.equal(third.forkFromJob, undefined)
  }
)

test('手机 Codex · 未发送的消息只恢复一次，新建会话保留工作区，不自动执行', mobile, async (t) => {
  const { page, job, requests, editor, tap, button } = await blockedPhone(t)
  await job({ state: 'failed', error: 'thread_busy', canFork: true })
  await button('重试原消息').waitFor()
  assert.equal(await editor.inputValue(), '继续上次讨论')
  await editor.fill('')
  await job({ canFork: false })
  await button('带上下文继续').waitFor({ state: 'hidden' })
  assert.equal(await editor.inputValue(), '')
  await tap('新建会话')
  await page.getByText('在电脑上创建 Codex 会话。').waitFor()
  assert.equal(await editor.inputValue(), '继续上次讨论')
  assert.equal((await requests()).length, 1)
  await tap('发送')
  await button('停止任务').waitFor()
  const second = (await requests())[1]
  assert.equal(second.thread, undefined)
  assert.equal(second.project, 'code')
  assert.equal(second.forkFromJob, undefined)
})

test(
  '手机 Codex · 分支未创建时只能返回原会话，保留原草稿且不把后续输入送入空会话',
  mobile,
  async (t) => {
    const { page, job, requests, editor, tap, button } = await blockedPhone(t)
    await job({ state: 'failed', error: 'thread_busy', canFork: true })
    await button('带上下文继续').waitFor()
    await editor.fill('失败后还要保留的草稿')
    await tap('带上下文继续')
    await page.getByText('正在创建分支').waitFor()
    await job({ state: 'failed', error: 'fork_changed' })
    await page.getByText(/原会话的进度已变化/).waitFor()
    assert.equal(await button('重试原消息').count(), 0)
    assert.equal(await editor.count(), 0)
    await tap('返回原会话')
    await page.getByText('历史回复').waitFor()
    assert.equal(await editor.inputValue(), '失败后还要保留的草稿')
    assert.equal((await requests()).length, 2)
  }
)

test(
  '手机 Codex · 无原始输入的脱敏回执不作为原消息重试，不覆盖新会话已有草稿',
  mobile,
  async (t) => {
    const { page, job, requests, editor, tap, button } = await blockedPhone(t)
    await job({ state: 'failed', error: 'thread_busy', canFork: true })
    await button('新建会话').waitFor()
    await tap('新建会话')
    await editor.fill('已经写好的新会话草稿')
    await tap('返回')
    await page.locator('.row').click()
    await button('重试原消息').waitFor()
    await editor.fill('')
    await job({ id: 'other', prompt: 'token=[已隐藏]' })
    await page.getByText(/原消息有内容已隐藏/).waitFor()
    assert.equal(await editor.inputValue(), '')
    assert.equal(await button('重试原消息').count(), 0)
    assert.equal(await button('带上下文继续').count(), 0)
    await tap('新建会话')
    await page.getByText('在电脑上创建 Codex 会话。').waitFor()
    assert.equal(await editor.inputValue(), '已经写好的新会话草稿')
    assert.equal((await requests()).length, 1)
  }
)

test('手机窄屏最近会话置顶和隐藏可恢复，群聊确认后只向选中的 Agent 派单', mobile, async (t) => {
  const p = await openPhone(t, true)
  const tap = (name) => p.getByRole('button', { name, exact: true }).click()
  await tap('最近会话')
  const menu = '检查工作区的配对权限 的选项'
  await tap(menu)
  await tap('置顶')
  await tap(menu)
  await tap('仅在最近隐藏')
  await p.getByLabel('筛选会话').selectOption('已隐藏')
  await tap(menu)
  await tap('恢复')
  await p.getByLabel('筛选会话').selectOption('置顶')
  await p.getByText(/检查工作区的配对权限/).waitFor()
  await tap('群聊')
  await p.locator('.inbox-room').click()
  await p.getByText('历史记录正文').waitFor()
  await p.locator('.phone-inbox summary').click()
  await p.getByLabel(/文档助手/).check()
  const text = p.getByLabel('群消息或任务')
  await text.fill('请整理记录')
  await p.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await p.locator('.cover').waitFor()
  await p.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await p.locator('.cover').waitFor({ state: 'hidden' })
  await p.getByText('历史记录正文').waitFor()
  assert.equal(await text.inputValue(), '请整理记录')
  p.once('dialog', (d) => d.dismiss())
  await tap('核对派单')
  const calls = () =>
    p.evaluate(() => window.fixture.requests.filter((r) => r.params?.action === 'dispatch'))
  assert.equal((await calls()).length, 0)
  await p.evaluate(() => {
    const original = window.fixture.call
    window.fixture.call = async function (op, params, ...args) {
      if (op === 'announce' && params?.action === 'dispatch') {
        window.fixture.call = original
        throw new Error('busy')
      }
      return original.call(this, op, params, ...args)
    }
  })
  p.once('dialog', (d) => d.accept())
  await tap('核对派单')
  await p.getByText(/先核对群内记录/).waitFor()
  assert.equal(await text.inputValue(), '请整理记录')
  assert.equal((await calls()).length, 0)
  p.once('dialog', (d) => d.accept())
  await tap('核对派单')
  await p.getByText('已派单').waitFor()
  assert.deepEqual((await calls())[0].params.targets, ['bot'])
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
})
