import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

test(
  'DeepSeek Windows · 展开才读取本机工作区，预览、翻页和确认选择互相独立',
  {
    skip: process.platform === 'darwin' && !existsSync('/Applications/Google Chrome.app'),
    timeout: 30000,
  },
  async (t) => {
    const bundle = await build({
      stdin: {
        contents:
          "import React from 'react';import {createRoot} from 'react-dom/client';import {DshPicker} from './src/dsh-picker';createRoot(document.querySelector('form')).render(<DshPicker room='room' workdir='' busy={false} select={path=>window.chosen=path}/>)",
        loader: 'tsx',
        resolveDir: process.cwd(),
      },
      bundle: true,
      platform: 'browser',
      write: false,
      minify: true,
    })
    const browser = await chromium.launch({ channel: 'chrome' })
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 500, height: 680 } })
    page.setDefaultTimeout(8000)
    await page.setContent('<form class="modal"></form>')
    await page.addStyleTag({ path: 'src/view.css' })
    await page.evaluate(() => {
      window.calls = []
      window.desk = {
        async dshBrowse(q) {
          window.calls.push(q.action)
          switch (q.action) {
            case 'projects':
              return {
                kind: q.action,
                projects: [
                  { id: 'p', name: '测试项目', path: 'D:\\工作目录 A&B' },
                  { id: 'p2', name: '另一项目', path: 'D:\\Other' },
                ],
                unavailable: 0,
              }
            case 'threads':
              return {
                kind: q.action,
                threads: [{ id: 't', title: '第一次问答', updated: 1781620700 }],
                partial: false,
              }
            case 'history':
              return {
                kind: q.action,
                messages: [{ label: '用户', text: q.cursor ? '早期消息' : '最新消息' }],
                next: q.cursor ? null : 'before',
              }
            case 'select':
              return { kind: q.action, path: 'D:\\工作目录 A&B' }
          }
        },
      }
    })
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    await page.locator('summary').waitFor()
    assert.deepEqual(await page.evaluate(() => window.calls), [])
    await page.locator('summary').click()
    await page.getByLabel('DeepSeek 工作区').selectOption('p')
    await page.getByText('查看历史', { exact: true }).click()
    await page.getByLabel('DeepSeek 历史会话').selectOption('t')
    await page.getByText('查看更早记录').click()
    const box = page.locator('.dsh-preview')
    assert.match(await box.textContent(), /早期消息.*最新消息/)
    assert.equal(await page.evaluate(() => window.chosen), undefined)
    await page.getByLabel('DeepSeek 工作区').selectOption('p2')
    assert.equal(await box.count(), 0)
    await page.getByLabel('DeepSeek 工作区').selectOption('p')
    await page.getByText('使用此工作区').click()
    await page.locator('details:not([open])').waitFor()
    assert.equal(await page.evaluate(() => window.chosen), 'D:\\工作目录 A&B')
    assert.deepEqual(await page.evaluate(() => window.calls), [
      'projects',
      'threads',
      'history',
      'history',
      'select',
    ])
  }
)
