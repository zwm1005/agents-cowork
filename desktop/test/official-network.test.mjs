import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { build } from 'esbuild'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron } from 'playwright-core'

const bundle = await build({
  stdin: {
    contents: [
      "export { defaults, configSchema, officialNetwork } from './src/protocol'",
      "export { SignalChannel } from './src/signal-channel'",
      "export { Link } from './src/link'",
    ].join('\n'),
    resolveDir: process.cwd(),
  },
  plugins: [
    {
      name: 'test-broker',
      setup(build) {
        build.onResolve({ filter: /^mqtt$/ }, () => ({ path: 'mqtt', namespace: 'mock' }))
        build.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
          contents: 'export default { connect: (...args) => window.connect(...args) }',
        }))
      },
    },
  ],
  write: false,
  format: 'esm',
  bundle: true,
  platform: 'node',
})
const { defaults, configSchema, officialNetwork, SignalChannel, Link } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
)

const root = 'tandem/v1/' + 'a'.repeat(40)
const now = () => Math.floor(Date.now() / 1000)
const broker = 'wss://official.invalid/mqtt'
const stun = 'stun:official.invalid:3478'
const turn = () => ({
  username: 'fixture',
  credential: randomBytes(12).toString('hex'),
  expiresAt: now() + 60,
  stun,
  urls: ['turn:official.invalid:3478?transport=udp', 'turn:official.invalid:3478?transport=tcp'],
})

function harness(t) {
  const calls = []
  const clients = []
  const timers = []
  const cloud = {
    async signal(req) {
      calls.push(req)
      return {
        broker,
        stun,
        username: 'test',
        password: 'once-' + calls.length,
        expiresAt: now() + 120,
      }
    },
    async status() {
      return { kind: 'guest', loginAvailable: true, limitBytes: 1, usedBytes: 1 }
    },
    async turn() {
      return turn()
    },
  }
  globalThis.window = {
    desk: { cloud },
    setTimeout(fn, ms) {
      timers.push({ fn, ms })
      return timers.length
    },
    connect(url, options) {
      const client = Object.assign(new EventEmitter(), {
        url,
        options,
        connected: true,
        end() {
          this.connected = false
        },
        subscribe(topic, { qos }, done) {
          this.topic = topic
          done(undefined, [{ qos }])
        },
        async publishAsync(target) {
          this.target = target
        },
      })
      clients.push(client)
      queueMicrotask(() => client.emit('connect'))
      return client
    },
  }
  globalThis.RTCPeerConnection = class {
    constructor(config) {
      this.config = config
    }
    getConfiguration() {
      return this.config
    }
    setConfiguration(config) {
      this.config = config
    }
    close() {}
  }
  t.after(() => {
    delete globalThis.window
    delete globalThis.RTCPeerConnection
  })
  return { calls, clients, cloud, timers }
}

test('三类信令按订阅主题取单次票据，成员发现断线重新取票，自建不取票', async (t) => {
  const { calls, clients, timers } = harness(t)
  const events = { ready: () => {}, unavailable: () => {}, message: () => {} }
  const official = officialNetwork()
  for (const [kind, side, prefix] of [
    ['invite', 'join', 'tg-'],
    ['link', 'host', 'td-'],
    ['discover', 'host', 'tp-'],
  ]) {
    const req = { kind, topic: root + '/' + side }
    const channel = new SignalChannel(official, req, events)
    await channel.start()
    const client = clients.at(-1)
    assert.deepEqual(calls.at(-1), req)
    assert.equal(client.url, broker)
    assert.equal(client.topic, req.topic)
    assert.equal(client.options.reconnectPeriod, 0)
    assert.ok(client.options.clientId.startsWith(prefix))
    await channel.publish('test')
    assert.equal(client.target, root + (kind === 'link' ? '/join' : '/host'))
    if (kind === 'discover') {
      client.emit('error', Error())
      client.emit('close')
      assert.equal(timers.length, 1)
      timers.pop().fn()
      await tick()
      assert.notEqual(client.options.password, clients.at(-1).options.password)
      assert(channel.connected)
    }
    channel.stop()
  }
  assert.equal(calls.length, 4)
  const local = new SignalChannel(defaults, { kind: 'link', topic: root + '/join' }, events)
  await local.start()
  assert.equal(clients.at(-1).url, defaults.broker)
  assert.equal(clients.at(-1).options.password, undefined)
  assert.equal(calls.length, 4)
  local.stop()
})

test('失效票据不能连接，取消后迟到的票据不再开连接', async (t) => {
  const { cloud, clients, timers } = harness(t)
  const request = { kind: 'invite', topic: root + '/host' }
  const subject = new SignalChannel(officialNetwork(), request, {
    ready: () => assert.fail(),
    unavailable: () => assert.fail(),
    message: () => assert.fail(),
  })
  cloud.signal = async () => ({ broker, expiresAt: now() - 1 })
  await subject.start()
  assert.equal(clients.length, 0)
  let grant
  cloud.signal = () =>
    new Promise((resolve) => {
      grant = resolve
    })
  timers.pop().fn()
  subject.stop()
  grant({ broker, expiresAt: now() + 120 })
  await tick()
  assert.equal(clients.length, 0)
})

test('已撤销会话暂停重新取票，重新登录后才重建发现连接', async (t) => {
  const { cloud, clients, timers } = harness(t)
  const original = cloud.signal
  cloud.signal = async () => {
    throw Error('expired')
  }
  cloud.status = async () => ({ kind: 'expired' })
  let prompt = false
  const client = new SignalChannel(
    officialNetwork(),
    { kind: 'discover', topic: root + '/host' },
    {
      ready: () => {},
      unavailable: (_, needsLogin) => {
        prompt = needsLogin
      },
      message: () => {},
    }
  )
  await client.start()
  assert(prompt)
  assert.equal(clients.length, 0)
  assert.equal(timers.length, 0)
  cloud.signal = original
  await client.start()
  assert(client.connected)
  client.stop()
})

async function prepareLink(t, only = false) {
  const link = new Link(
    officialNetwork(only),
    'demo',
    '12345678',
    true,
    () => {},
    () => {}
  )
  t.after(() => link.close())
  await link.start('12345678')
  await tick()
  return link
}

test('官方模式拒绝自定义地址和持久凭据。额度耗尽时保留 STUN，强制中继不降级', async (t) => {
  const { cloud } = harness(t)
  assert(configSchema.safeParse(officialNetwork(true)).success)
  for (const fields of [
    { broker },
    { stun },
    { turn: 'turn:other.invalid' },
    { username: 'test', password: 'fixture' },
  ]) {
    assert.equal(configSchema.safeParse({ ...officialNetwork(), ...fields }).success, false)
  }
  cloud.turn = async () => null
  const auto = await prepareLink(t)
  assert.deepEqual((await auto.setup()).config, {
    iceTransportPolicy: 'all',
    iceServers: [{ urls: stun }],
  })
  const forced = await prepareLink(t, true)
  assert.equal(await forced.setup(), undefined)
  assert.equal(forced.closed, true)
})

test('凭据返回迟缓时允许直连，迟到的 TURN 只补给未连通的通道', async (t) => {
  const { cloud, timers } = harness(t)
  for (const connected of [false, true]) {
    let grant
    cloud.turn = () =>
      new Promise((resolve) => {
        grant = resolve
      })
    const link = await prepareLink(t)
    const starting = link.setup()
    assert.equal(timers.at(-1).ms, 1200)
    timers.pop().fn()
    const pc = await starting
    assert.equal(pc.config.iceTransportPolicy, 'all')
    assert.deepEqual(pc.config.iceServers, [{ urls: stun }])
    link.connected = connected
    const relay = turn()
    grant(relay)
    await tick()
    if (connected) {
      assert.equal(pc.config.iceServers.length, 1)
    } else {
      assert.deepEqual(pc.config.iceServers[1].urls, relay.urls)
      assert.equal(pc.config.iceServers[1].credential, relay.credential)
    }
    assert.equal(link.net.password, '')
    link.close()
  }
})

test(
  '真实桌面 · 旧自建地址与密文独立保存，启动不申领凭据，切回后不访问官方',
  { timeout: 45000 },
  async (t) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ACW-official-settings-')))
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }))
    const entry = join(home, 'entry.cjs')
    const desk = join(home, 'desk.json')
    const self = {
      ...defaults,
      broker: 'wss://own.invalid/mqtt',
      turn: 'turn:own.invalid:3478',
      username: 'fixture',
      relayOnly: true,
    }
    writeFileSync(
      desk,
      JSON.stringify({
        profile: { device: '12345678' },
        mcpOptOut: true,
        net: self,
        encrypted: Buffer.from('test').toString('base64'),
      })
    )
    writeFileSync(
      entry,
      [
        "const {safeStorage} = require('electron')",
        'safeStorage.isEncryptionAvailable = () => true',
        "safeStorage.encryptString = () => Buffer.from('test')",
        "safeStorage.decryptString = () => { global.reads++; return 'mock-only' }",
        'global.reads = 0',
        'global.calls = []',
        "global.fetch = async (url) => { global.calls.push(new URL(url).pathname); throw Error('offline') }",
        'require(' + JSON.stringify(resolve('build/main.cjs')) + ')',
      ].join('\n')
    )

    async function launch(check) {
      const app = await _electron.launch({
        args: [entry],
        env: {
          ...process.env,
          DESK_TEST_HOME: home,
          DESK_TEST_VAULT: randomBytes(32).toString('hex'),
          ACW_CLOUD: 'http://127.0.0.1:45020',
        },
      })
      try {
        const page = await app.firstWindow()
        page.setDefaultTimeout(6000)
        await page.locator('#group-open').waitFor()
        await check(page, app)
        assert(!readFileSync(desk, 'utf8').includes('mock-only'))
      } finally {
        await app.close()
      }
    }
    const settings = async (page) => {
      assert.equal(
        await page.getByText(/使用自己的服务器|此版本使用自建服务|连接设置|自托管/).count(),
        0
      )
      await page.getByRole('button', { name: '设置', exact: true }).click()
      await page
        .getByRole('group', { name: '服务来源' })
        .getByRole('button', { name: '自托管' })
        .waitFor()
    }
    const save = async (page) => {
      await page.locator('#confirm').click()
      await page.locator('.net-modal').waitFor({ state: 'hidden' })
    }
    await launch(async (page, app) => {
      assert.equal((await page.evaluate(() => window.desk.settings())).net.broker, self.broker)
      await settings(page)
      await page.getByRole('button', { name: '官方服务', exact: true }).click()
      await save(page)
      const current = await page.evaluate(() => window.desk.settings())
      assert.deepEqual(current.net, officialNetwork(true))
      assert(!current.selfHosted)
      assert(!current.net.password)
      assert.deepEqual(await app.evaluate(() => global.calls), [])
      assert.equal(JSON.parse(readFileSync(desk)).previousSelfHosted.net.turn, self.turn)
    })
    await launch(async (page, app) => {
      await page.locator('#group-join').waitFor()
      await page.getByRole('button', { name: '访客与中继用量', exact: true }).waitFor()
      assert.equal(await page.getByRole('button', { name: '登录', exact: true }).count(), 0)
      assert.equal(await app.evaluate(() => global.reads), 0)
      assert.deepEqual(await app.evaluate(() => global.calls), [])
      await settings(page)
      await page.getByRole('button', { name: '自托管', exact: true }).click()
      await page.locator('.net-fields input').first().waitFor()
      assert.equal(await page.locator('.net-fields input').first().inputValue(), self.broker)
      assert.equal(await page.locator('.net-fields input').last().inputValue(), 'mock-only')
      await save(page)
      const current = await page.evaluate(() => window.desk.settings())
      assert.deepEqual(current.net, { ...self, password: 'mock-only' })
      assert(!JSON.parse(readFileSync(desk)).previousSelfHosted)
      const calls = await app.evaluate(() => global.calls)
      assert(calls.every((v) => v === '/v1/config'))
      await settings(page)
      await assert.rejects(page.evaluate(() => window.desk.cloud.turn()))
      assert.deepEqual(await app.evaluate(() => global.calls), calls)
    })
  }
)
