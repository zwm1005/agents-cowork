import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { randomBytes, createHash, createCipheriv, createDecipheriv } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { buildSync } from 'esbuild'
import { chromium } from 'playwright-core'
const key = () => randomBytes(16).toString('hex')
const owner = 'AA000001',
  peer = 'BB000002'
async function start(t, room = key()) {
  const dir = mkdtempSync(join(tmpdir(), 'work-'))
  const token = key() + key()
  const proc = spawn(
    existsSync('/opt/miniconda3/bin/python') ? '/opt/miniconda3/bin/python' : 'python3',
    [
      '-Bu',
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
        TANDEM_PROJECT: 'test',
        TANDEM_ROOM: room,
        TANDEM_OWNER: owner,
        TANDEM_DIGEST: createHash('sha256').update(token).digest('hex'),
        TEST_DB: join(dir, 'db'),
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    }
  )
  t.after(() => {
    proc.kill()
    rmSync(dir, { recursive: true, force: true })
  })
  const [url] = await once(createInterface({ input: proc.stdout }), 'line')
  const base = url + '/tandem/'
  let cookie = ''
  async function post(action, data) {
    const res = await fetch(base + 'api/' + action, {
      method: 'POST',
      body: JSON.stringify(data),
      headers: {
        Authorization: 'Bearer ' + token,
        Origin: url,
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
    })
    const result = await res.json()
    assert.equal(res.status, 200, result.error)
    if (res.headers.has('set-cookie')) {
      cookie = res.headers.get('set-cookie').split(';')[0]
    }
    return result
  }
  await post('sync', {
    room,
    messages: [],
    members: [owner, peer].map((device, i) => ({
      device,
      name: i ? '协作员' : '发起人',
      online: true,
      reachable: true,
    })),
  })
  return { base, post, room, dir, token }
}
test('群任务设备 · 入群自动授权、私信隔离、加密排队、断线重启、分析草稿和撤权', (t) =>
  exerciseBoard(t, false))
test('群任务设备 · 统一隔离分析路径保留任务草稿、重启去重及撤权校验', (t) => exerciseBoard(t, true))
async function exerciseBoard(t, unified) {
  const temp = mkdtempSync(join(tmpdir(), 'membership-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const bundle = join(temp, 'work.cjs')
  buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { WorkClient } from './src/tasks/work-client'
        export { createReadonlyHost } from './src/agents/readonly-host'
        export { directRequest } from './src/tasks/intake'
        export { taskMembers, memberCredential } from './src/tasks/work-access'
        export { createRoom, keys, admit, welcome } from './src/membership'`,
    },
    outfile: bundle,
    platform: 'node',
    bundle: true,
  })
  const {
    WorkClient,
    createReadonlyHost,
    directRequest,
    createRoom,
    keys,
    admit,
    welcome,
    taskMembers,
    memberCredential,
  } = createRequire(import.meta.url)(bundle)
  const group = await createRoom('test', owner, '发起人')
  const pair = await keys()
  const admitted = await admit(group, { device: peer, key: pair.public, name: '协作员' })
  const info = { ...welcome(admitted), self: peer, privateKey: pair.private }
  const { base, post, room, dir } = await start(t, group.id)
  const file = join(dir, 'work.sqlite')
  const members = await taskMembers(admitted)
  const access = await memberCredential(info)
  assert.equal(members[1].digest, createHash('sha256').update(access).digest('hex'))
  assert(!JSON.stringify(members).includes(access))
  await assert.rejects(memberCredential({ ...info, privateKey: group.privateKey }))
  await assert.rejects(memberCredential({ ...info, id: key() }))
  await assert.rejects(taskMembers(info))
  const other = await keys()
  const expanded = await admit(admitted, { device: 'ABAB1234', name: '新同事', key: other.public })
  assert.deepEqual((await taskMembers(expanded)).slice(0, 2), members)
  const secret = randomBytes(32)
  const vault = () => ({
    seal(text) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', secret, iv)
      const bytes = Buffer.concat([cipher.update(text), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), bytes])
    },
    open(raw) {
      const decipher = createDecipheriv('aes-256-gcm', secret, raw.subarray(0, 12))
      decipher.setAuthTag(raw.subarray(12, 28))
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString()
    },
  })
  await post('login', await post('open', { room }))
  const requests = []
  let offline = false,
    loss = false,
    modelCalls = 0
  async function infer(mode, payload, signal, task) {
    modelCalls++
    assert.equal(mode, 'work')
    assert.equal(task, undefined)
    assert.match(payload.message, /排查订单/)
    assert.doesNotMatch(payload.message, /私信/)
    return { outcome: 'completed', summary: '本机结果待核实' }
  }
  const host = unified ? createReadonlyHost(':memory:', infer) : undefined
  t.after(() => host?.close())
  function create() {
    return new WorkClient(
      file,
      vault,
      () => undefined,
      () => true,
      unified ? async () => assert.fail('不得回退旧分析入口') : infer,
      async (url, options) => {
        requests.push(JSON.parse(options.body))
        if (offline) {
          throw Error('断线')
        }
        const response = await fetch(base + 'api/' + url.split('/').at(-1), options)
        if (loss) {
          loss = false
          throw Error('回执丢失')
        }
        return response
      },
      'https://tasks.invalid/tandem/',
      host?.analyze
    )
  }
  let client = create()
  t.after(() => client.close())
  const run = (cmd) => client.call(info, cmd, () => undefined)
  const cards = { op: 'cards', sources: [] }
  assert.equal((await run({ ...cards, sources: [key()] })).connected, false)
  assert.deepEqual(requests, [{ room: createHash('sha256').update(room).digest('hex') }])
  await post('membership', { room, members })
  assert.equal((await run(cards)).connected, true)
  offline = true
  const msg = { id: key(), text: '请帮我排查订单退款异常', mine: true, type: 'chat' }
  client.capture(info, { ...msg, id: key(), text: '排查私信', type: 'task' })
  client.capture(info, { ...msg, id: key(), restored: true })
  client.capture(info, msg)
  await new Promise((r) => setTimeout(r, 20))
  client.close()
  assert(!readFileSync(file).includes(msg.text))
  client = create()
  offline = false
  const result = await run({ ...cards, sources: [msg.id] })
  assert.equal(result.cards.length, 1)
  const id = result.cards[0].id
  const detail = () => run({ op: 'detail', id, before: 0 })
  assert.equal((await run({ op: 'list', filter: 'all', before: 0, q: '' })).items.length, 1)
  const rev = (await detail()).item.rev
  loss = true
  assert.equal(
    (await run({ op: 'assign', id, key: key(), round: 1, rev, agents: [peer] })).queued,
    true
  )
  await run(cards)
  const task = (await detail()).item.runs[0]
  await run({ op: 'claim', key: key(), id, round: 1, run: task.id, version: task.version })
  const draft = await run({ op: 'analyze', id, run: task.id })
  assert.equal(modelCalls, 1)
  assert.equal(draft.summary, '本机结果待核实')
  assert.equal((await detail()).events.length, 3)
  async function waitForPhase(read, phase) {
    for (let i = 0; i < 100; i++) {
      const status = (await read()).item.runs[0].activity
      if (status?.phase === phase) {
        return status
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.fail('未同步上报阶段 ' + phase)
  }
  await waitForPhase(detail, 'draft')
  // 先在发送端筛选，未选择公开的内容不会传给任务接口。
  for (const text of [
    '帮我查下支付通知异常',
    '麻烦帮我看下这个报错',
    '请核对今天的对账差异',
    '帮我定位一下无法登录的原因',
    '你好，帮我查下支付异常',
    '退款失败了，帮我排查一下',
  ]) {
    assert(directRequest(text), text)
  }
  for (const text of [
    '今天天气怎么样',
    '在吗，下午有时间吗',
    '辛苦了，收到',
    '不用排查了',
    '排查好了吗',
    '排查这么久辛苦了',
    '帮我查下今天中午吃什么',
    '查一下几点开会',
    '这个怎么排查',
    '请分析一下 token=demo123',
    '帮我查下这个接口 私下处理',
    '帮我检查' + '字'.repeat(2400),
  ]) {
    assert(!directRequest(text), text)
  }
  const firstDirect = {
    type: 'task',
    id: key(),
    text: '帮我查下退款失败原因',
    mine: true,
    peer: owner,
    workShare: 'auto',
  }
  const before = requests.length
  for (const fields of [
    { mine: false },
    { workShare: undefined },
    { workShare: 'manual' },
    { image: 'data:image/png;base64,AAAA' },
    { replyTo: key() },
    { viaCodex: true },
    { cancelled: true },
    { restored: true },
    { sample: 'A' },
    { text: '谢谢' },
    { text: '帮我分析 token=demo123' },
    { text: '现在怎么样了' },
  ]) {
    client.capture(info, { ...firstDirect, ...fields })
  }
  assert.equal(requests.length, before)
  await assert.rejects(
    client.call(info, { op: 'direct', source: firstDirect.id }, () => ({
      ...firstDirect,
      workShare: undefined,
    }))
  )
  loss = true
  client.capture(info, firstDirect)
  await run(cards)
  client.close()
  client = create()
  const incoming = await run({ ...cards, directSources: [firstDirect.id] })
  assert.equal(incoming.cards.length, 1)
  const publicTask = incoming.cards[0]
  assert.equal(publicTask.source, firstDirect.id)
  assert.equal(publicTask.runs.length, 1)
  assert.equal(publicTask.runs[0].device, owner)
  assert.equal(publicTask.state, 'offered')
  assert(!JSON.stringify(requests).includes(firstDirect.id))
  assert(!JSON.stringify(requests).includes('demo123'))
  const manual = { ...firstDirect, workShare: 'manual', id: key() }
  const assigned = await client.call(
    info,
    { op: 'direct', source: manual.id, lead: peer, text: '伪造内容' },
    () => manual
  )
  const manualDetail = await run({ op: 'detail', id: assigned.id, before: 0 })
  assert.equal(manualDetail.item.runs[0].device, owner)
  assert.equal(manualDetail.events[0].body, manual.text)
  assert.equal(modelCalls, 1)
  const direct = { id: key(), type: 'task', mine: false, text: '帮我查下支付异常', peer: owner }
  const pulse = { phase: 'command', elapsed: 72, idle: 60 }
  const count = requests.length
  assert.equal(client.directActivity(info, direct), undefined)
  assert.equal(requests.length, count)
  const source = createHash('sha256')
    .update('work-direct-v1:' + room + ':' + direct.id)
    .digest('hex')
    .slice(0, 32)
  const created = await post('device', {
    room,
    device: owner,
    command: {
      op: 'direct',
      key: key(),
      source,
      lead: peer,
      text: direct.text,
      auto: true,
    },
  })
  const readPublic = () => run({ op: 'detail', id: created.id, before: 0 })
  const emit = client.directActivity(info, { ...direct, publicTask: true })
  emit(pulse)
  assert.equal((await waitForPhase(readPublic, 'command')).idle, 60)
  const sent = requests.slice(count).find((req) => req.command?.op === 'activity')
  assert.deepEqual(sent.command.progress, pulse)
  assert(!JSON.stringify(requests.slice(count)).includes(direct.text))
  assert(!JSON.stringify(requests.slice(count)).includes(direct.id))
  await assert.rejects(run(sent.command))
  await post('registration', { op: 'unpair', device: peer })
  assert.equal((await run(cards)).connected, false)
  await assert.rejects(run({ op: 'analyze', id, run: task.id }))
  assert.equal(modelCalls, 1)
  await post('membership', { room, members })
  assert.equal((await run(cards)).connected, false)
  await post('registration', { op: 'restore', device: peer })
  assert.equal((await run(cards)).connected, true)
  client.forget(room)
}
test('任务中心网页 · 建单、分派、澄清、聚焦、验收、搜索与归档', { timeout: 45000 }, async (t) => {
  const { base, room, post } = await start(t)
  const { ticket } = await post('open', { room })
  const browser = await chromium.launch({
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
  })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1080, height: 780 } })
  const errors = []
  page.setDefaultTimeout(5500)
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(base + '#' + ticket)
  const click = async (label) => page.getByRole('button', { name: label, exact: true }).click()
  const select = (name, value) => page.getByLabel(name, { exact: true }).selectOption(value)
  const fill = async (value) => page.locator('#work textarea').fill(value)
  await page.locator('#members').click()
  assert.equal(await page.getByRole('button', { name: '授权任务设备' }).count(), 0)
  page.once('dialog', (dialog) => dialog.accept())
  await click('停用任务权限')
  await click('恢复任务权限')
  await page.getByRole('button', { name: '停用任务权限' }).waitFor()
  await click('任务中心')
  for (const q of ['排查库存', '排查退款']) {
    await click('新建任务')
    await fill(q)
    await click('公开建单')
    await page.getByRole('heading', { name: q }).waitFor()
    if (q === '排查库存') {
      await click('‹ 任务看板')
    }
  }
  await select('负责人', owner)
  await click('确认分派')
  await click('接单')
  await select('消息类型', 'ask')
  await fill('哪个环境？')
  await click('发送')
  await page.getByText('哪个环境？', { exact: true }).waitFor()
  await fill('预发')
  await click('发送')
  await page.getByText('@发起人 预发').waitFor()
  await fill('退款草稿')
  await click('‹ 任务看板')
  await page.getByText('排查库存', { exact: true }).click()
  assert.equal(await page.locator('#work textarea').inputValue(), '')
  assert(!(await page.locator('#work').innerText()).includes('预发'))
  await click('‹ 任务看板')
  await page.getByText('排查退款', { exact: true }).click()
  assert.equal(await page.locator('#work textarea').inputValue(), '退款草稿')
  await select('消息类型', 'finish')
  await fill('已找到回调')
  await click('发送')
  await page.getByText('待验收', { exact: true }).waitFor()
  await fill('最终核实结论')
  await click('发送')
  await page.getByText('最终核实结论', { exact: true }).waitFor()
  await click('归档任务')
  await page.getByText('恢复归档', { exact: true }).waitFor()
  await click('‹ 任务看板')
  await click('归档')
  await page.getByRole('searchbox').fill('最终核实')
  await click('搜索')
  await page.locator('.wk-item').waitFor()
  assert.equal(await page.locator('.wk-item').count(), 1)
  await page.setViewportSize({ width: 370, height: 750 })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.locator('.wk-item').click()
  await click('结论')
  await page.getByText('最终核实结论', { exact: true }).waitFor()
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  if (process.env.WORK_SCREENSHOT) {
    await page.screenshot({ path: process.env.WORK_SCREENSHOT, fullPage: true })
  }
  const tinted = await page.evaluate(() => {
    const result = []
    for (const el of document.querySelectorAll('#work *,header *,nav *')) {
      const styles = getComputedStyle(el)
      for (const prop of ['color', 'backgroundColor', 'borderTopColor']) {
        const match = styles[prop].match(/^rgba?\((\d+), (\d+), (\d+)/)
        if (match && (match[1] !== match[2] || match[2] !== match[3])) {
          result.push([el.className, prop, styles[prop]])
        }
      }
    }
    return result
  })
  assert.deepEqual(tinted, [])
  assert.deepEqual(errors, [])
})
test('任务中心分析切到其他群后继续，返回时保留待审核草稿', async (t) => {
  const browser = await chromium.launch({
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
  })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<div id="work"></div>')
  const script = buildSync({
    entryPoints: ['../backend/web/work.js'],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    globalName: 'WorkUI',
    write: false,
  }).outputFiles[0].text
  await page.addScriptTag({ content: script })
  await page.evaluate(async () => {
    const room = 'AAAA1111'
    const id = '1'.repeat(32)
    const run = '2'.repeat(32)
    window.drafts = new Map()
    window.running = new Set()
    window.started = false
    window.release = () => {}
    const board = {
      items: [],
      members: [{ device: room, name: '执行人', enabled: true, online: true }],
      me: room,
      owner: 'BBBB2222',
      write: true,
      mode: 'manual',
    }
    const detail = {
      item: {
        id,
        number: 1,
        state: 'working',
        title: '核对测试任务',
        author: 'BBBB2222',
        round: 1,
        updated: Date.now(),
        archived: false,
        rev: 1,
        following: false,
        runs: [{ id: run, device: room, state: 'WORKING', lead: true, version: 1 }],
      },
      events: [],
      more: false,
    }
    window.phase = (phase) => {
      detail.item.runs[0].activity = { phase, elapsed: 88, idle: 0, updated: Date.now() }
    }
    const request = async (command) => structuredClone(command.op === 'list' ? board : detail)
    const options = {
      interval: 200,
      drafts: window.drafts,
      running: window.running,
      keepAnalysisOnDestroy: true,
      analyze: async () => {
        window.started = true
        await new Promise((resolve) => {
          window.release = resolve
        })
        return { summary: '跨群完成的分析草稿', outcome: 'completed' }
      },
      stop: async () => {},
    }
    window.mount = async () => {
      window.controller = WorkUI.mountWork(document.querySelector('#work'), request, options)
      await window.controller.show(id)
    }
    await window.mount()
  })
  const typing = page.locator('#work textarea')
  await typing.fill('不要覆盖输入')
  await page.evaluate(() => window.phase('command'))
  await page.locator('.wk-activity').filter({ hasText: '执行命令' }).waitFor({ timeout: 4000 })
  await page.evaluate(() => window.controller.relabel())
  assert.match(await page.locator('.wk-activity').innerText(), /执行命令/)
  assert.equal(await typing.inputValue(), '不要覆盖输入')
  await typing.fill('')
  await page.getByRole('button', { name: '本机只读分析' }).click()
  await page.waitForFunction(() => window.started)
  await page.evaluate(() => {
    window.controller.destroy()
    window.release()
  })
  await page.waitForFunction(() => window.drafts.get('1'.repeat(32)) === '跨群完成的分析草稿')
  await page.evaluate(() => window.mount())
  assert.equal(await page.locator('#work textarea').inputValue(), '跨群完成的分析草稿')
})

test('任务中心切换语言保留未提交的搜索、负责人、协作者和正文', async (t) => {
  const browser = await chromium.launch({
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
  })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<div id="work"></div>')
  const { localize } = await import('../scripts/localize.mjs')
  const path = resolve('../backend/web/work.js')
  const code = localize(readFileSync(path, 'utf8'), path)
  await page.addScriptTag({
    content: buildSync({
      stdin: {
        contents: code + "\nexport { chooseLanguage, subscribeLanguage } from './src/language'",
        resolveDir: process.cwd(),
      },
      platform: 'browser',
      format: 'iife',
      bundle: true,
      write: false,
      globalName: 'WorkUI',
    }).outputFiles[0].text,
  })
  await page.evaluate(async () => {
    const board = {
      me: 'A',
      owner: 'A',
      write: true,
      mode: 'manual',
      items: [],
      members: ['A', 'B'].map((device) => ({ device, name: device, enabled: true, online: true })),
    }
    const item = {
      id: '1',
      number: 1,
      title: '测试任务',
      state: 'new',
      author: 'A',
      round: 1,
      updated: Date.now(),
      rev: 1,
      runs: [],
    }
    window.requests = 0
    const controller = WorkUI.mountWork(document.querySelector('#work'), async ({ op }) => {
      window.requests++
      return op === 'list' ? board : { item, events: [] }
    })
    WorkUI.subscribeLanguage(() => controller.relabel())
    window.controller = controller
    await controller.show()
  })
  const search = page.locator('input[type=search]')
  await search.fill('搜索原文')
  await page.evaluate(() => WorkUI.chooseLanguage('en'))
  assert.equal(await search.inputValue(), '搜索原文')
  await page.evaluate(() => window.controller.show('1'))
  const lead = page.locator('.wk-team select')
  await lead.selectOption('A')
  await page.locator('summary').first().click()
  const extra = page.locator('input[value=B]')
  await extra.check()
  await page.locator('textarea').fill('草稿原文')
  await page.evaluate(() => WorkUI.chooseLanguage('zh-Hans'))
  assert.equal(await lead.getAttribute('aria-label'), '负责人')
  assert.equal(await lead.inputValue(), 'A')
  assert.ok(await extra.isChecked())
  assert.equal(await page.locator('textarea').inputValue(), '草稿原文')
  assert.equal(await page.evaluate(() => window.requests), 2)
})
