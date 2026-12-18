// 只用内存中的项目和任务，在移动浏览器验证多助手导航。无需启动真实桌面或模型。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

async function openPhone(t) {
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
  assets.set(
    'icon-180.png',
    readFileSync('../ios/CoWork/Assets.xcassets/AppIcon.appiconset/AppIcon.png')
  )
  await page.route('**/*', (route) => {
    const key = basename(new URL(route.request().url()).pathname)
    const type = { js: 'text/javascript', css: 'text/css', png: 'image/png', html: 'text/html' }
    return assets.has(key)
      ? route.fulfill({ body: assets.get(key), contentType: type[key.split('.').at(-1)] })
      : route.abort()
  })
  await page.addInitScript(() => {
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
      now: Date.now,
      requests: [],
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
          case 'snapshot':
            return structuredClone({
              projects: projects.filter((p) => control.readable.includes(p.id)),
              threads: threads.filter((t) => control.readable.includes(t.project)),
              control,
            })
          case 'history':
            return {
              turns: [{ id: 'turn', messages: [{ user: false, text: '历史回复' }] }],
              next: null,
            }
          case 'submit':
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
  })
  await page.goto('https://cowork.invalid/index.html')
  return page
}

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
