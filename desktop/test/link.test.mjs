import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import mp from 'mqtt-packet'
async function broker(t) {
  const srv = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(srv, 'listening')
  const events = []
  srv.on('connection', (ws) => {
    const parser = mp.parser({ protocolVersion: 5 })
    const send = (p) => ws.send(mp.generate(p, { protocolVersion: 5 }))
    ws.on('message', (buf) => parser.parse(buf))
    parser.on('packet', (p) => {
      switch (p.cmd) {
        case 'connect':
          send({ cmd: 'connack', reasonCode: 0, sessionPresent: false })
          break
        case 'subscribe':
          ws.topic = p.subscriptions[0].topic
          send({ cmd: 'suback', messageId: p.messageId, granted: [1] })
          break
        case 'publish':
          assert.match(p.topic, /^tandem\/v1\/[a-f0-9]{40}\/(host|join)$/)
          assert.equal(p.retain, false)
          events.push(p.payload.toString())
          for (const other of srv.clients) {
            if (other.topic === p.topic) {
              other.send(
                mp.generate(
                  { cmd: 'publish', topic: p.topic, payload: p.payload, qos: 0 },
                  { protocolVersion: 5 }
                )
              )
            }
          }
          send({ cmd: 'puback', messageId: p.messageId, reasonCode: 0 })
          break
        case 'pingreq':
          send({ cmd: 'pingresp' })
          break
      }
    })
  })
  t.after(() => {
    for (const w of srv.clients) {
      w.terminate()
    }
    srv.close()
  })
  return { broker: 'ws://127.0.0.1:' + srv.address().port + '/mqtt', events }
}
const bundled = await build({
  stdin: {
    contents:
      "import {Link} from './src/link'; import {defaults,makeCode} from './src/protocol'; Object.assign(window,{Link,defaults,makeCode})",
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: 'browser',
  format: 'iife',
  write: false,
})
const script = bundled.outputFiles[0].text
async function engine(t) {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<!doctype html><title>RTC link test</title>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  // 浏览器启动失败也要关闭本地测试服务，否则测试进程会一直等待。
  t.after(() => server.close())
  const browser = await chromium.launch({
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
  })
  t.after(() => browser.close())
  const pages = await Promise.all([browser.newPage(), browser.newPage()])
  for (const p of pages) {
    p.on('pageerror', (e) => t.diagnostic('page error ' + e.message.slice(0, 150)))
    await p.goto('http://127.0.0.1:' + server.address().port + '/')
    await p.addScriptTag({ content: script })
  }
  return pages
}
async function run(t, kind) {
  const [a, b] = await engine(t)
  if (kind === 'already-open') {
    // 模拟加入端绑定事件时已错过 open，仍须向发起端确认身份。
    await b.evaluate(() => {
      Object.defineProperty(RTCDataChannel.prototype, 'onopen', { set() {} })
    })
  }
  if (kind === 'lost-intro') {
    await b.evaluate(() => {
      const send = RTCDataChannel.prototype.send
      window.identityCount = 0
      RTCDataChannel.prototype.send = function (data) {
        if (JSON.parse(data).type === 'intro' && ++window.identityCount === 1) {
          return
        }
        return send.call(this, data)
      }
    })
  }
  const live = kind === 'emqx'
  const local = live ? null : await broker(t)
  const net = local ? { broker: local.broker, stun: 'stun:127.0.0.1:39891' } : {}
  if (kind === 'relay' || kind === 'relay-tcp') {
    const port = 40000 + Math.floor(Math.random() * 9000)
    const secret = randomBytes(20).toString('hex')
    const child = spawn(
      '/opt/homebrew/bin/turnserver',
      [
        '-n',
        '--no-tls',
        ...(kind === 'relay-tcp' ? ['--no-udp'] : []),
        '-L',
        '127.0.0.1',
        '-E',
        '127.0.0.1',
        '-p',
        String(port),
        '--lt-cred-mech',
        '--realm',
        'local.test',
        '--user',
        'desk:' + secret,
        '--allow-loopback-peers',
        '--no-multicast-peers',
        '--min-port=50120',
        '--max-port=50160',
        '--log-file=stdout',
        '--pidfile=/dev/null',
      ],
      { stdio: 'ignore' }
    )
    t.after(() => child.kill('SIGTERM'))
    await delay(700)
    assert.equal(child.exitCode, null)
    Object.assign(net, {
      username: 'desk',
      password: secret,
      turn: 'turn:127.0.0.1:' + port,
      relayOnly: true,
    })
  }
  const start = async (p, host, code) =>
    p.evaluate(
      async ({ host, code, net, project }) => {
        window.msg = []
        window.s = {}
        window.link = new Link(
          { ...defaults, ...net },
          project,
          host ? '12345678' : '87654321',
          host,
          (s) => (window.s = s),
          (m) => window.msg.push(m)
        )
        await window.link.start(code)
      },
      { host, net, code, project: !host && kind === 'mismatch' ? 'other' : 'orders-demo' }
    )
  const wait = async (p, phase) => {
    try {
      await p.waitForFunction(
        (x) => window.s?.phase === x || window.s?.phase === 'offline',
        phase,
        { timeout: 37000 }
      )
      const result = await p.evaluate(() => ({ phase: s.phase, info: s.info, route: s.route }))
      assert.equal(result.phase, phase, result.info)
      return result
    } catch (e) {
      t.diagnostic(
        JSON.stringify(await Promise.all([a, b].map((p) => p.evaluate(() => window.s?.info))))
      )
      throw e
    }
  }
  const code = await a.evaluate(() => makeCode())
  assert.match(code, /^\d{8}$/)
  await start(a, true, code)
  await wait(a, 'waiting')
  await start(b, false, code)
  if (kind === 'mismatch') {
    assert.match((await wait(a, 'offline')).info, /项目标识/)
    assert.match((await wait(b, 'offline')).info, /项目标识/)
    return
  }
  await wait(a, 'review')
  assert.equal(await a.evaluate(() => s.verify), await b.evaluate(() => s.verify))
  assert.equal(await a.evaluate(() => !!link.pc), false)
  await a.evaluate((yes) => link.approve(yes), kind !== 'reject')
  if (kind === 'reject') {
    assert.match((await wait(b, 'offline')).info, /拒绝/)
    return
  }
  await Promise.all([wait(a, 'ready'), wait(b, 'ready')])
  if (kind === 'lost-intro') {
    assert.equal(await b.evaluate(() => window.identityCount), 2)
  }
  for (const p of [a, b]) {
    await p.waitForFunction(() => s.route !== 'WebRTC', null, { timeout: 6000 })
    const route = await p.evaluate(() => s.route)
    t.diagnostic(kind + ' ' + route)
    if (kind === 'relay' || kind === 'relay-tcp') {
      assert.equal(route, 'TURN 中继')
    }
  }
  for (const [src, dst] of [
    [a, b],
    [b, a],
  ]) {
    for (let i = 0; i < 3; i++) {
      const packet = {
        type: 'task',
        id: randomBytes(16).toString('hex'),
        project: 'orders-demo',
        text: '仅作连接回环验证 ' + i,
      }
      await src.evaluate((m) => link.send(m), packet)
      await dst.waitForFunction((id) => window.msg.some((m) => m.id === id), packet.id, {
        timeout: 4000,
      })
      assert.deepEqual(await dst.evaluate((id) => msg.find((m) => m.id === id), packet.id), packet)
      await dst.evaluate((m) => link.send({ ...m, type: 'result', text: '已核对' }), packet)
      await src.waitForFunction(
        (id) => window.msg.some((m) => m.type === 'result' && m.id === id),
        packet.id,
        { timeout: 4000 }
      )
    }
  }
  if (local) {
    for (const record of local.events) {
      assert(!/orders-demo|candidate:|v=0|仅作连接|已核对/.test(record))
    }
  }
  await a.evaluate(() => link.close())
  await wait(b, 'offline')
}
for (const kind of process.env.LIVE_EMQX === '1'
  ? ['emqx']
  : ['direct', 'already-open', 'lost-intro', 'reject', 'mismatch', 'relay', 'relay-tcp']) {
  test('真实 WebRTC ' + kind, { timeout: 68000 }, (t) => run(t, kind))
}

test('内置中继仅匹配团队地址，保留自定义账号，换服不附带团队凭据', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents:
        "export {Link} from './src/link'; export {defaults,configSchema} from './src/protocol'",
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external',
    define: {
      __HAS_TEAM_RELAY__: 'true',
      __TEAM_RELAY__: JSON.stringify({ username: 'team', password: 'fixture-only' }),
    },
  })
  const req = (await import('node:module')).createRequire(import.meta.url)
  const m = { exports: {} }
  const load = new Function('module', 'exports', 'require', outputFiles[0].text)
  load(m, m.exports, req)
  const { Link, defaults, configSchema } = m.exports
  const setup = (overrides) => new Link({ ...defaults, ...overrides }).net
  assert.equal(setup({}).username, 'team')
  assert.equal(setup({ turn: defaults.turn + '?transport=tcp' }).username, 'team')
  assert.equal(setup({ turn: 'turn:other.test:3478' }).password, '')
  assert.equal(setup({ username: 'custom', password: 'different' }).username, 'custom')
  assert(configSchema.safeParse({ ...defaults, relayOnly: true }).success)
  assert(
    !configSchema.safeParse({ ...defaults, relayOnly: true, turn: 'turn:other.test:3478' }).success
  )
  assert.equal(defaults.password, '')
})
