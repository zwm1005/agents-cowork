// 两台隔离的 Mac、两台模拟手机与真实网关协议。旧版私网转 WSS，新装只使用 WSS。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, webkit } from 'playwright-core'
import WebSocket from 'ws'

test('多人同站配对、登录回跳、旧版设备迁移和跨账号撤权隔离', { timeout: 45000 }, async (t) => {
  const { outputFiles } = await build({
    stdin: {
      contents: "export * from './src/pwa/link';export * from './src/pwa/registry'",
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', outputFiles[0].text)(
    mod,
    mod.exports,
    createRequire(import.meta.url)
  )
  const { Link, newKeys, Registry } = mod.exports
  let url, tunnel
  async function mac(name, ip) {
    const link = new Link(
      { ...newKeys(), devices: [], scope: { owner: name, projects: [name] } },
      () => {},
      {
        list: async () => ({ owner: name, projects: [{ fingerprint: name }] }),
        snapshot: async () => ({
          projects: [{ name, id: name, directoryHint: name }],
          threads: [],
          partial: false,
        }),
      }
    )
    const invite = link.invite()
    const register = async () => {
      const res = await fetch(url + 'host', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Cowork-Peer': ip },
        body: JSON.stringify(link.registration()),
      })
      assert.equal(res.status, 200)
      return res.json()
    }
    const calls = []
    const receive = link.receive.bind(link)
    link.receive = (body, ...args) => {
      calls.push(JSON.parse(body).account)
      return receive(body, ...args)
    }
    let socket,
      connects = 0
    const channel = new Registry(link, ip, () => {
      connects++
      socket = new WebSocket(tunnel, { headers: { 'X-Cowork-Peer': '192.0.2.1' } })
      return socket
    })
    t.after(() => channel.close())
    const reverse = async () => {
      assert.equal(await channel.sync(true), true)
    }
    const reconnect = async () => {
      const before = connects
      socket.terminate()
      for (let i = 0; i < 60 && connects === before; i++) {
        await new Promise((ok) => setTimeout(ok, 100))
      }
      assert.equal(connects, before + 1)
      await reverse()
    }
    if (!ip) {
      return { link, invite, calls, register: reverse, reconnect }
    }
    const server = createServer(async (req, res) => {
      try {
        const chunks = []
        for await (const chunk of req) {
          chunks.push(chunk)
        }
        const body = Buffer.concat(chunks)
        const result = await link.receive(body, req.headers['x-cowork-signature'])
        await register()
        res.end(JSON.stringify(result))
      } catch {
        res.writeHead(403).end()
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    return { link, invite, calls, register, port: server.address().port, reverse, reconnect }
  }
  const a = await mac('甲的项目', '100.100.1.1'),
    b = await mac('乙的项目')
  const python =
    process.env.PYTHON ||
    (existsSync('/opt/miniconda3/bin/python') ? '/opt/miniconda3/bin/python' : 'python3')
  const child = spawn(
    python,
    [
      '-B',
      '-u',
      '-c',
      `
import gateway as g,sys,asyncio,threading
server=g.ThreadingHTTPServer(('127.0.0.1',0),g.Handler)
g.ORIGIN='http://127.0.0.1:'+str(server.server_port)
g.COOKIE='test-id'
g.sessions.update({'101':{},'202':{}})
def authenticated(sid):
    if sid not in g.sessions:
        raise PermissionError()
    return sid
g.current=authenticated
g.config=dict(key=sys.argv[2],ip='100.100.1.1')
ports={'100.100.1.1':int(sys.argv[1])}
original=g.http.client.HTTPConnection
g.http.client.HTTPConnection=lambda ip,port,timeout: original('127.0.0.1',ports[ip],timeout=timeout)
async def main():
    async with g.Hub(g.register_channel,g.remove_channel).serve(0) as ws:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        print(g.ORIGIN+g.BASE,'ws://127.0.0.1:'+str(ws.sockets[0].getsockname()[1])+'/cowork/tunnel')
        await asyncio.Future()
asyncio.run(main())
`,
      String(a.port),
      a.link.publicKey,
    ],
    { cwd: 'pwa-server', stdio: ['ignore', 'pipe', 'inherit'] }
  )
  t.after(() => child.kill())
  ;[url, tunnel] = (await once(child.stdout, 'data'))[0].toString().trim().split(' ')
  const routeA = await a.register()
  await b.register()
  const browser =
    process.env.COWORK_TEST_WEBKIT === '1'
      ? await webkit.launch()
      : await chromium.launch({ channel: 'chrome' })
  t.after(() => browser.close())
  async function phone() {
    const page = await browser.newPage({
      viewport: { width: 375, height: 812 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block',
    })
    page.setDefaultTimeout(9000)
    await page.route('**/*', async (route) => {
      const path = route.request().url().slice(url.length).split('#')[0] || 'index.html'
      if (['api', 'session'].includes(path)) {
        return route.continue()
      }
      if (!/^(index.html|app.js|app.css|manifest.webmanifest|icon-\d+.png)$/.test(path)) {
        return route.abort()
      }
      return route.fulfill({ path: '../.build/pwa/web/cowork/' + path })
    })
    return page
  }
  const login = (p, account) => p.context().addCookies([{ name: 'test-id', value: account, url }])
  const [x, y] = await Promise.all([phone(), phone()])
  await x.goto(url + '#pair=' + a.invite.code)
  await x.getByText('使用统一账号登录').waitFor()
  assert.equal(x.url(), url)
  await login(x, '101')
  await login(y, '202')
  await y.goto(url + '#pair=' + b.invite.code + '0')
  await y.getByText(/邀请已过期/).waitFor()
  assert.equal(y.url(), url)
  const input = y.getByLabel('电脑邀请码')
  const submit = y.getByText('核对目标电脑')
  assert.equal(await input.getAttribute('inputmode'), 'numeric')
  for (const value of ['1234567', '123456789', 'ABCD23456789', '1234x5678']) {
    await input.fill(value)
    assert(await submit.isDisabled())
  }
  await input.fill('0012 3456')
  assert.equal(await input.inputValue(), '0012 3456')
  assert(await submit.isEnabled())
  await input.fill('')
  if (process.env.PHONE_SHOTS) {
    await y.screenshot({ path: 'test-output/phone-select.png' })
  }
  assert.equal(a.calls.length + b.calls.length, 0)
  await input.pressSequentially(b.invite.code)
  assert.equal(await input.inputValue(), b.invite.code.match(/.{4}/g).join(' '))
  await Promise.all([x.goto(url), submit.click()])
  await Promise.all([x, y].map((p) => p.getByText('发起配对').click()))
  for (const [device, p, account] of [
    [a, x, '101'],
    [b, y, '202'],
  ]) {
    const text = await p.locator('.code').textContent()
    assert.match(text, /^[0-9]{4} [0-9]{4}$/)
    const { pending } = device.link.admin('list')
    assert.equal(pending.length, 1)
    assert.equal(pending[0].account, account)
    assert.equal(pending[0].code, text.replaceAll(' ', ''))
    device.link.admin('approve', pending[0].code)
  }
  await Promise.all([x, y].map((p) => p.getByText('确认绑定').click()))
  await x.getByText('甲的项目', { exact: true }).first().waitFor()
  await y.getByText('乙的项目', { exact: true }).first().waitFor()
  // 旧手机不重新输入邀请码，原账号、密钥、设备和授权沿用。两台 Mac 共用一个出口。
  const before = structuredClone(a.link.admin('list').devices)
  await a.reverse()
  await Promise.all([a.reconnect(), b.reconnect()])
  await Promise.all([x.reload(), y.reload()])
  await x.getByText('甲的项目', { exact: true }).first().waitFor()
  await y.getByText('乙的项目', { exact: true }).first().waitFor()
  assert.deepEqual(a.link.admin('list').devices, before)
  // 还原旧版 IndexedDB 结构，仅保留原账号的不可导出密钥。
  await x.evaluate(async (route) => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('agents-cowork-identity-v1', 1)
      req.onsuccess = () => {
        const tx = req.result.transaction('devices', 'readwrite')
        const store = tx.objectStore('devices')
        const old = store.get('101:' + route)
        old.onsuccess = () => {
          store.put(old.result, '101')
          store.delete('101:' + route)
        }
        tx.oncomplete = () => {
          req.result.close()
          resolve()
        }
        tx.onabort = reject
      }
    })
    localStorage.clear()
  }, routeA.route)
  await Promise.all([x.reload(), y.reload()])
  await x.getByText('甲的项目', { exact: true }).first().waitFor()
  await y.getByText('乙的项目', { exact: true }).first().waitFor()
  assert.equal(a.link.admin('list').devices.length, 1)
  await login(x, '202')
  await x.reload()
  await x.getByLabel('电脑邀请码').waitFor()
  await x.goto(url + '#pair=' + b.invite.code)
  await x.getByText(/邀请已过期/).waitFor()
  b.link.admin('revoke', b.link.admin('list').devices[0].id)
  await b.register()
  await y.reload()
  await y.getByLabel('电脑邀请码').waitFor()
  assert.deepEqual([...new Set(a.calls)], ['101'])
  assert.deepEqual([...new Set(b.calls)], ['202'])
})
