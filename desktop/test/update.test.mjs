import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { generateKeyPairSync, sign, randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  existsSync,
  cpSync,
  realpathSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { buildSync } from 'esbuild'
import { _electron } from 'playwright-core'
import electron from 'electron'
import { spawnSync } from 'node:child_process'

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'CoWork 更新-')))
after(() => rmSync(tmp, { recursive: true, force: true }))
const outfile = join(tmp, 'test.cjs')
buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents:
      "export * from './src/updates/store'; export * from './src/updates/client'; export * from './src/updates/launch'",
  },
  outfile,
  platform: 'node',
  bundle: true,
})
const { files, UpdateStore, hash, UpdateClient, readManifest, watchLaunch } = createRequire(
  import.meta.url
)(outfile)
const { privateKey, publicKey: key } = generateKeyPairSync('ed25519')
const publicKey = key.export({ type: 'spki', format: 'pem' })
const token = randomBytes(32).toString('hex')
const runtime = JSON.parse(readFileSync('package.json')).devDependencies.electron
const make = () => new UpdateStore(mkdtempSync(join(tmp, 'store-')), publicKey, '1.0.0', runtime)

function pack(version = '1.0.1', overrides = {}, built = false, changes = {}) {
  const data = {}
  const sums = {}
  for (const name of files) {
    const bytes = changes[name]
      ? Buffer.from(changes[name])
      : built
        ? readFileSync(join(name === 'phone-host.cjs' ? 'runtime' : 'build', name))
        : Buffer.from(version + name)
    sums[name] = hash(bytes)
    data[name] = bytes.toString('base64')
  }
  const payload = gzipSync(JSON.stringify(data))
  const info = {
    product: 'io.github.zwm1005.agentscowork',
    channel: 'team',
    format: 1,
    version,
    electron: runtime,
    sha256: hash(payload),
    bytes: payload.length,
    notes: '改善群任务',
    files: sums,
    ...overrides,
  }
  const manifest = JSON.stringify(info)
  const signature = sign(null, Buffer.from(manifest), privateKey).toString('base64')
  return { metadata: Buffer.from(JSON.stringify({ manifest, signature })), payload, info }
}
test('只接受签名、版本、大小、内容和文件名全部匹配的应用包', () => {
  const store = make()
  const { metadata, payload, info } = pack()
  assert.equal(readManifest(metadata, publicKey).version, '1.0.1')
  const bad = Buffer.from(metadata.toString().replace('1.0.1', '1.0.2'))
  assert.throws(() => store.install(bad, payload, '1.0.0'))
  assert.throws(() => store.install(metadata, payload, '1.0.1'))
  assert.throws(() => store.install(metadata, payload.subarray(1), '1.0.0'))
  const wrong = Buffer.from(payload)
  wrong[10] ^= 1
  assert.throws(() => store.install(metadata, wrong, '1.0.0'))
  for (const value of [
    { version: '../wrong' },
    { channel: 'other' },
    { electron: '45.9.0' },
    { files: { ...info.files, '../evil': hash(payload) } },
    { files: { ...info.files, 'view.js': hash(payload) } },
  ]) {
    const p = pack('1.0.1', value)
    assert.throws(() => store.install(p.metadata, p.payload, '1.0.0'))
  }
  assert.equal(store.select(true).version, '1.0.0')
})
test('新版本必须先成功启动，损坏或上次启动失败时自动回退，MCP 仅使用确认的版本', () => {
  const store = make()
  const a = pack('1.0.2')
  const b = pack('1.0.11')
  store.install(a.metadata, a.payload, '1.0.0')
  assert.equal(store.select(false).version, '1.0.0')
  const first = store.select(true)
  assert(first.trial)
  store.confirm(first)
  assert.equal(store.select(false).version, '1.0.2')
  store.install(b.metadata, b.payload, '1.0.2')
  assert.equal(store.select(true).version, '1.0.11')
  const fallback = store.select(true)
  assert.equal(fallback.version, '1.0.2')
  assert.equal(fallback.failed, '1.0.11')
  writeFileSync(join(first.directory, 'view.js'), 'corrupt')
  assert.equal(store.select(true).version, '1.0.0')
})
test('合并并发检查，下载中断后重试，拒绝重定向和超长包，不重复下载', async () => {
  const store = make()
  const a = pack()
  const changes = []
  let blobs = 0
  const client = new UpdateClient(
    store,
    store.select(true),
    token,
    (s) => changes.push(s),
    async (url, req) => {
      assert.equal(req.redirect, 'error')
      assert.equal(req.headers.Authorization, 'Bearer ' + token)
      if (url.endsWith('latest.json')) {
        return new Response(a.metadata)
      }
      assert(url.endsWith(a.info.sha256 + '.gz'))
      blobs++
      if (blobs === 1) {
        throw Error('offline')
      }
      if (blobs === 2) {
        return new Response(Buffer.concat([a.payload, Buffer.alloc(1)]))
      }
      return new Response(a.payload)
    }
  )
  const p = client.check()
  assert.equal(client.check(), p)
  assert.equal((await p).phase, 'error')
  assert.equal((await client.check()).phase, 'error')
  assert.equal(store.select(true).version, '1.0.0')
  assert.equal((await client.check()).phase, 'ready')
  assert(changes.some((s) => s.progress === 100))
  assert.equal((await client.check()).phase, 'ready')
  assert.equal(blobs, 3)
  client.close()
})
test('同版和低版不下载，运行环境不兼容时提示完整升级', async () => {
  for (const [a, phase] of [
    [pack('1.0.0'), 'current'],
    [pack('0.9.8'), 'current'],
    [pack('1.1.0', { electron: '50.0.0' }), 'manual'],
  ]) {
    const store = make()
    const client = new UpdateClient(
      store,
      store.select(true),
      token,
      () => {},
      async (url) => {
        assert(url.endsWith('/latest.json'))
        return new Response(a.metadata)
      }
    )
    assert.equal((await client.check()).phase, phase)
    client.close()
  }
})

test('关闭后不轮询，手动检查只显示版本，确认下载前若换版需重新确认', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const store = make()
  let latest = pack()
  const calls = []
  const client = new UpdateClient(
    store,
    store.select(true),
    token,
    () => {},
    async (url) => {
      calls.push(url)
      return new Response(url.endsWith('latest.json') ? latest.metadata : latest.payload)
    }
  )
  assert.equal(client.status.automatic, true)
  client.setAutomatic(false)
  client.start()
  t.mock.timers.tick(24 * 3600000)
  assert.equal(calls.length, 0)
  const offer = await client.check()
  assert.equal(offer.phase, 'available')
  t.mock.timers.tick(24 * 3600000)
  assert.equal(calls.length, 1)
  latest = pack('1.0.2')
  const newer = await client.check(offer.version)
  assert.equal(newer.phase, 'available')
  assert.equal(newer.version, '1.0.2')
  assert(calls.every((url) => url.endsWith('/latest.json')))
  assert.equal((await client.check(newer.version)).phase, 'ready')
  assert.equal(calls.filter((url) => url.endsWith('.gz')).length, 1)
  client.setAutomatic(true)
  assert.equal(client.setAutomatic(false).phase, 'ready')
  assert.equal(store.select(true).version, '1.0.2')
  client.close()
})

test('下载中关闭会取消传输，迟到的响应不会落盘，重开立即检查', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const store = make()
  const a = pack()
  const waiting = Promise.withResolvers()
  const started = Promise.withResolvers()
  let blobs = 0
  const client = new UpdateClient(
    store,
    store.select(true),
    token,
    () => {},
    async (url, req) => {
      if (url.endsWith('latest.json')) {
        return new Response(a.metadata)
      }
      blobs++
      if (blobs === 1) {
        started.resolve(req.signal)
        await waiting.promise
      }
      return new Response(a.payload)
    }
  )
  client.start()
  t.mock.timers.tick(8000)
  const pending = client.check()
  const signal = await started.promise
  assert.equal(client.status.phase, 'downloading')
  client.setAutomatic(false)
  assert(signal.aborted)
  waiting.resolve()
  assert.equal((await pending).phase, 'idle')
  assert.equal(store.select(true).version, '1.0.0')
  t.mock.timers.tick(24 * 3600000)
  assert.equal(client.status.phase, 'idle')
  client.setAutomatic(true)
  t.mock.timers.tick(1)
  assert.equal(client.status.phase, 'checking')
  assert.equal((await client.check()).phase, 'ready')
  assert.equal(blobs, 2)
  client.close()
})

async function harness(t) {
  const home = mkdtempSync(join(tmp, 'profile-'))
  const version = '99.0.0'
  const sample = pack(version, {}, true)
  const entry = join(tmp, 'start.cjs')
  const bootstrap = readFileSync('src/updates/bootstrap.ts', 'utf8')
    .replace('app.isPackaged ? __UPDATES__ : null', '__UPDATES__')
    .replace('const base = app.getVersion()', "const base = '1.0.0'")
  buildSync({
    stdin: { resolveDir: resolve('src/updates'), contents: bootstrap, loader: 'ts' },
    platform: 'node',
    bundle: true,
    external: ['electron'],
    outfile: entry,
    define: { __UPDATES__: JSON.stringify({ publicKey, token }) },
    banner: {
      js: "globalThis.fetch=async (url)=>new Response(require('node:fs').readFileSync(require('node:path').join(__dirname,url.endsWith('latest.json')?'mock.json':'mock.gz')))",
    },
  })
  writeFileSync(join(tmp, 'mock.json'), sample.metadata)
  writeFileSync(join(tmp, 'mock.gz'), sample.payload)
  for (const name of files) {
    if (existsSync(join('build', name))) {
      cpSync(join('build', name), join(tmp, name))
    }
  }
  const vault = randomBytes(32).toString('hex')
  async function launch() {
    const app = await _electron.launch({
      args: [entry],
      env: { ...process.env, DESK_TEST_HOME: home, DESK_TEST_VAULT: vault },
    })
    t.after(() => app.close().catch(() => {}))
    const page = await app.firstWindow()
    page.setDefaultTimeout(19000)
    await page.locator('#group-open').waitFor()
    return { app, page }
  }

  return { launch, home, version, entry, vault }
}

test(
  '隔离 Electron 自动下载，重启切换并确认新版本，原用户目录不变',
  { timeout: 65000 },
  async (t) => {
    const { launch, home, version } = await harness(t)
    const first = await launch()
    assert.equal(await first.page.locator('.version').innerText(), 'v1.0.0')
    const device = await first.page.evaluate(
      async () => (await window.desk.settings()).profile.device
    )
    await first.page.getByRole('button', { name: /重启更新/ }).waitFor()
    assert.equal(await first.page.locator('.version').innerText(), 'v1.0.0')
    await first.app.close()
    const next = await launch()
    assert.equal(await next.page.locator('.version').innerText(), 'v99.0.0')
    const info = await next.page.evaluate(async () => await window.desk.settings())
    assert.equal(info.profile.device, device)
    await next.page.locator('.sidefoot button.settings').last().click()
    await next.page.getByRole('button', { name: '检查更新' }).click()
    await next.page.getByText('已是最新版本').waitFor()
    assert(existsSync(join(home, 'desktop-updates-v1', version, 'good')))
  }
)

test('软件更新开关立即保存，重启保留，仅手动确认后下载', { timeout: 65000 }, async (t) => {
  const { launch, home, version } = await harness(t)
  const open = async () => {
    const { app, page } = await launch()
    await page.locator('.sidefoot button.settings').last().click()
    const panel = page.getByRole('region', { name: '软件更新' })
    const toggle = panel.getByRole('switch', { name: '自动下载更新' })
    await toggle.waitFor()
    return { app, page, panel, toggle }
  }
  const first = await open()
  assert(await first.toggle.isChecked())
  await first.toggle.click()
  await first.panel.getByText('已关闭自动检查和下载').waitFor()
  assert.equal(JSON.parse(readFileSync(join(home, 'desk.json'))).automaticUpdates, false)
  await first.app.close()
  const next = await open()
  assert.equal(await next.toggle.isChecked(), false)
  await next.panel.getByRole('button', { name: '检查更新' }).click()
  await next.panel.getByText('发现新版本 v' + version).waitFor()
  await next.page.locator('.sidefoot .update-dot').waitFor()
  await next.panel.locator('.update-dot').waitFor()
  assert(!existsSync(join(home, 'desktop-updates-v1', version)))
  if (process.env.COWORK_UPDATE_SHOT) {
    await next.page.getByRole('button', { name: '取消', exact: true }).click()
    const button = next.page.locator('.sidefoot button.settings').last()
    await button.locator('.update-dot').waitFor()
    await next.page.mouse.move(320, 120)
    await next.page.locator('.sidefoot').screenshot({
      path: process.env.COWORK_UPDATE_SHOT,
      scale: 'css',
    })
    await button.click()
  }
  await next.panel.getByRole('button', { name: '下载更新' }).click()
  await next.panel.getByRole('button', { name: '重启更新' }).waitFor()
  assert.equal(await next.page.locator('.sidefoot .update-dot').count(), 1)
  await next.app.close()
  const upgraded = await open()
  assert.equal(await upgraded.page.locator('.version').innerText(), 'v' + version)
  assert.equal(await upgraded.toggle.isChecked(), false)
  assert.equal(await upgraded.page.locator('.update-dot').count(), 0)
  await upgraded.toggle.click()
  await upgraded.panel.getByText('已是最新版本').waitFor()
  assert.equal(JSON.parse(readFileSync(join(home, 'desk.json'))).automaticUpdates, true)
})

test('启动看护 · 超时、迟到的确认、从前可用的版本再次启动失败，单次回滚且不会反复尝试', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const store = make()
  const install = (v) => {
    const p = pack(v)
    store.install(p.metadata, p.payload, '1.0.0')
    return store.select(true)
  }
  const a = install('1.0.1')
  store.confirm(a)
  const b = install('1.0.2')
  let restarts = 0
  const guard = watchLaunch(
    b,
    () => store.confirm(b),
    () => restarts++
  )
  t.mock.timers.tick(90000)
  guard.ready()
  guard.recover()
  assert.equal(restarts, 1)
  assert.equal(store.select(false).version, '1.0.1')
  const back = store.select(true)
  assert.equal(back.version, '1.0.1')
  assert.equal(back.failed, '1.0.2')
  assert(
    watchLaunch(
      back,
      () => {},
      () => restarts++
    ).recover()
  )
  assert.equal(store.select(false).version, '1.0.0')
  assert.equal(restarts, 2)
  const original = store.select(true)
  assert.equal(original.version, '1.0.0')
  assert(
    !watchLaunch(
      original,
      () => {},
      () => restarts++
    ).recover()
  )
  const fixed = install('1.0.3')
  const ok = watchLaunch(
    fixed,
    () => store.confirm(fixed),
    () => restarts++
  )
  ok.ready()
  assert(!ok.recover())
  t.mock.timers.tick(180000)
  assert.equal(restarts, 2)
  assert.equal(store.select(true).version, '1.0.3')
})
test('存在多份待更新包时，启动失败直接回到已确认版本，跳过其他未验证候选', () => {
  const store = make()
  for (const v of ['1.0.1', '1.0.2', '1.0.3']) {
    const release = pack(v)
    store.install(release.metadata, release.payload, '1.0.0')
    if (v === '1.0.1') {
      store.confirm(store.select(true))
    }
  }
  assert.equal(store.select(true).version, '1.0.3')
  assert.equal(store.select(true).version, '1.0.1')
  assert.equal(store.select(true).version, '1.0.1')
})
test(
  '签名更新故障演练 · 异步初始化、主界面和入口加载失败均请求重启，上一版可正常打开',
  { timeout: 65000 },
  async (t) => {
    const { entry, launch, home, vault } = await harness(t)
    const store = new UpdateStore(home, publicKey, '1.0.0', runtime)
    const previous = pack('98.0.0', {}, true)
    store.install(previous.metadata, previous.payload, store.base)
    const settings = join(home, 'desk.json')
    const identity = { device: 'AABB1234' }
    writeFileSync(
      settings,
      JSON.stringify({ profile: identity, mcpOptOut: true, automaticUpdates: false })
    )
    const before = readFileSync(settings)
    const good = await launch()
    await good.page.waitForFunction(
      () => document.querySelector('.version')?.textContent === 'v98.0.0'
    )
    await good.app.close()
    assert.equal(store.select(false).version, '98.0.0')
    const request = join(home, 'restarts')
    // 拦截系统重启动作，防止测试窗口脱离测试进程。随后用同一数据目录启动签名旧版。
    const failedEntry = join(home, 'simulate.cjs')
    writeFileSync(
      failedEntry,
      [
        'const {app}=require("electron")',
        'app.relaunch=()=>require("node:fs").appendFileSync(' + JSON.stringify(request) + ',"1")',
        'require(' + JSON.stringify(entry) + ')',
      ].join('\n')
    )
    const main = readFileSync('build/application.cjs', 'utf8')
    const faults = [
      {
        'application.cjs':
          "require('electron').Menu.setApplicationMenu=()=>{throw Error('模拟初始化失败')};\n" +
          main,
      },
      { 'view.js': 'window.desk.updateStatus().then(()=>window.desk.launchFailed())' },
      { 'application.cjs': "throw Error('模拟入口损坏')" },
    ]
    for (const [i, change] of faults.entries()) {
      const version = '98.0.' + (i + 1)
      const bad = pack(version, {}, true, change)
      store.install(bad.metadata, bad.payload, '98.0.0')
      const fail = spawnSync(electron, [failedEntry], {
        env: { ...process.env, DESK_TEST_HOME: home, DESK_TEST_VAULT: vault },
        timeout: 12000,
        encoding: 'utf8',
      })
      assert.equal(fail.status, 1, String(fail.error ?? fail.stderr.slice(-280)))
      assert.equal(readFileSync(request, 'utf8'), '1'.repeat(i + 1))
      assert(!existsSync(join(store.root, version, 'good')))
      assert.equal(store.select(false).version, '98.0.0')
      const old = await launch()
      assert.equal(await old.page.locator('.version').innerText(), 'v98.0.0')
      const status = await old.page.evaluate(() => window.desk.updateStatus())
      assert.match(status.message, /已恢复可用版本/)
      assert.equal(
        (await old.page.evaluate(() => window.desk.settings())).profile.device,
        identity.device
      )
      assert(before.equals(readFileSync(settings)))
      await old.app.close()
    }
  }
)
