import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

test(
  'R05 手机窄屏可核对发送目标、拒绝和批准原文、查询与撤权，切换本机目标不沿用草稿',
  { skip: !existsSync('/Applications/Google Chrome.app') },
  async (t) => {
    const { outputFiles } = await build({
      entryPoints: ['src/pwa/app.tsx'],
      outdir: 'test-output',
      write: false,
      bundle: true,
      minify: true,
      plugins: [
        {
          name: 'test-link',
          setup(builder) {
            builder.onLoad({ filter: /[\\/]pwa[\\/]client\.ts$/ }, () => ({
              contents: [
                "export const openLink=async()=>({client:window.paired,account:'12'})",
                'export function clearInvite(){} export function captureInvite(){} export function logout(){}',
                'export function normalizeInvite(v){return v} export function validInvite(){return false}',
              ].join('\n'),
            }))
          },
        },
      ],
    })
    const browser = await chromium.launch({ channel: 'chrome' })
    t.after(() => browser.close())
    const page = await browser.newPage({
      viewport: { width: 320, height: 640 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block',
    })
    page.setDefaultTimeout(5000)
    const files = new Map(outputFiles.map((f) => [basename(f.path), Buffer.from(f.contents)]))
    files.set('index.html', readFileSync('src/pwa/index.html'))
    await page.route('**/*', (route) => {
      const file = basename(new URL(route.request().url()).pathname)
      const type = { js: 'text/javascript', css: 'text/css', html: 'text/html' }
      return files.has(file)
        ? route.fulfill({ contentType: type[file.split('.').at(-1)], body: files.get(file) })
        : route.abort()
    })
    await page.addInitScript(() => {
      const destination = 'https://service.example.com/long-path/knowledge-base/rpc'
      const state = {
        epoch: 'current',
        items: [
          {
            targetId: 'remote',
            label: '知识库',
            target: 'remoteText',
            destination,
            mode: 'execute',
          },
          {
            targetId: 'local',
            label: 'Claude Code',
            workspaceLabel: '开发目录',
            target: 'local',
            mode: 'view',
          },
        ],
      }
      window.paired = {
        account: '12',
        now: Date.now,
        requests: [],
        pauseOutbound() {
          state.items[0].mode = 'view'
          state.job.state = 'inputRequired'
          state.job.canSupplement = false
        },
        enableResume() {
          state.items[1].mode = 'execute'
          state.job = {
            targetId: 'local',
            ticket: 'original',
            state: 'completed',
            canResume: true,
            text: '一条本机答复',
          }
        },
        revoke() {
          state.items = []
          state.epoch = 'next'
          delete state.job
        },
        async call(op, input) {
          if (op === 'status') {
            return { stage: 'bound' }
          }
          const control = { readable: [], remote: [], epoch: 'v1' }
          if (op === 'snapshot') {
            return { projects: [], threads: [], control }
          }
          if (op === 'activity') {
            return control
          }
          if (op !== 'agents' || input.protocol !== 'remoteTextV1') {
            throw Error('unavailable')
          }
          this.requests.push(input)
          if (input.action === 'start') {
            state.job = {
              targetId: input.targetId,
              ticket: input.ticket,
              text: '',
              state: 'approval',
              approval: {
                approvalId: crypto.randomUUID(),
                action: 'outboundText',
                text: input.text,
                destination,
                expires: Date.now() + 60000,
              },
            }
          } else if (input.action === 'decide') {
            if (
              input.approvalId !== state.job.approval.approvalId ||
              input.ticket !== state.job.ticket
            ) {
              throw Error('expired')
            }
            delete state.job.approval
            state.job.state = input.allow ? 'running' : 'rejected'
            state.job.canQuery = input.allow
          } else if (input.action === 'query') {
            state.job.state = 'completed'
            state.job.canQuery = false
            state.job.text = '仅基于当前文字的答复'
          }
          return structuredClone(state)
        },
      }
    })
    await page.goto('https://paired.invalid/index.html')
    await page.locator('.pa-open').click()
    const send = async (text) => {
      await page.getByLabel('任务正文').fill(text)
      await page.getByRole('button', { name: '预览发送内容' }).click()
      await page.getByText('确认发送到远程服务').waitFor()
      assert.equal(await page.locator('.pa-confirm .pa-result').innerText(), text)
      assert.match(await page.locator('.pa-confirm .pa-target').innerText(), /knowledge-base\/rpc/)
      assert.equal(
        await page.locator('.pa-body').evaluate((el) => el.scrollWidth <= el.clientWidth),
        true
      )
    }
    await send('第一条\n逐字确认')
    await page.getByRole('button', { name: '拒绝' }).click()
    await page.getByLabel('任务正文').fill('不应泄漏的草稿')
    await page.getByLabel('选择 Agent').selectOption('local')
    assert.equal(await page.getByLabel('任务正文').count(), 0)
    await page.getByLabel('选择 Agent').selectOption('remote')
    assert.equal(await page.getByLabel('任务正文').inputValue(), '')
    await send('第二条')
    await page.getByRole('button', { name: '确认发送', exact: true }).click()
    await page.getByRole('button', { name: '查询状态' }).waitFor()
    await page.evaluate(() => window.paired.pauseOutbound())
    await page.getByLabel('刷新 Agent').click()
    await page.getByText('已暂停发送 · 仅可查看或取消原任务').waitFor()
    await page.getByRole('button', { name: '申请取消' }).waitFor()
    assert.equal(await page.getByLabel('任务正文').count(), 0)
    await page.getByRole('button', { name: '查询状态' }).click()
    await page.getByText('仅基于当前文字的答复').waitFor()
    assert.equal(await page.getByLabel('任务正文').count(), 0)
    const approval = await page.evaluate(() =>
      window.paired.requests.filter((r) => r.action === 'decide')
    )
    assert.deepEqual(
      approval.map((command) => command.allow),
      [false, true]
    )
    assert.equal(
      approval.every((command) => !command.text && !command.destination),
      true
    )
    await page.evaluate(() => window.paired.enableResume())
    await page.getByLabel('刷新 Agent').click()
    await page.getByLabel('选择 Agent').selectOption('local')
    await page.getByRole('button', { name: '新建对话' }).waitFor()
    await page.getByLabel('任务正文').fill('只接上次的对话')
    await page.getByRole('button', { name: '继续上次对话' }).click()
    await page.waitForFunction(() =>
      window.paired.requests.some((r) => r.resumeTicket === 'original')
    )
    const continuation = await page.evaluate(() =>
      window.paired.requests.find((r) => r.resumeTicket)
    )
    assert.equal(continuation.targetId, 'local')
    assert.notEqual(continuation.ticket, continuation.resumeTicket)
    assert.equal(continuation.sessionRef, undefined)
    await page.evaluate(() => window.paired.revoke())
    await page.getByLabel('刷新 Agent').click()
    await page.getByText('这台设备尚未授权，请在电脑上设置手机权限。').waitFor()
    assert.equal(await page.getByText('仅基于当前文字的答复').count(), 0)
  }
)
