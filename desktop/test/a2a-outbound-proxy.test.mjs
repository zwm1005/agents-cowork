import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import dns from 'node:dns/promises'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import tls from 'node:tls'
import { buildSync } from 'esbuild'
import { cipher, mockA2ANetwork } from './a2a-outbound-fixture.mjs'

const dir = mkdtempSync(join(tmpdir(), 'cowork-a2a-proxy-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const outfile = join(dir, 'proxy.cjs')
buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: `export { createRemoteAuth } from './src/agents/a2a/auth'
    export { createRemoteRuntime } from './src/agents/a2a/runtime'
    export { agentCard } from './src/a2a/card'`,
  },
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile,
})
const { createRemoteAuth, createRemoteRuntime, agentCard } = createRequire(import.meta.url)(outfile)
const owner = { entry: 'local', scopeId: 'settings', principal: 'admin', grantRevision: 1 }
const origin = 'https://calculator.example'
const endpoint = origin + '/a2a'
const card = agentCard(origin, '1.0')
const auto = { mode: 'auto' }
const token = () => randomBytes(32).toString('hex')
const rpc = {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'SendMessage',
    params: {
      message: { role: 'ROLE_USER', messageId: 'check', parts: [{ text: 'private-test-text' }] },
    },
  }),
}
const allow = () => true
const verified = (auth, pending) =>
  auth.trial(owner, pending, allow, async (send) => (await send(endpoint, rpc)).ok)
async function register(auth, proxy, secret) {
  const { discoveryRef } = await auth.discover(owner, origin, undefined, proxy)
  const pending = await auth.save(owner, { alias: '测试', discoveryRef, proxy }, () => secret)
  return verified(auth, pending)
}
function fixture(t, resolveProxy) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const options = {
    db,
    vault: () => cipher,
    inboundDigests: () => [],
    authorizeSettings: allow,
    resolveProxy,
  }
  return { db, auth: createRemoteAuth(options), options }
}

test('A2A 代理 · 旧版本直连密文兼容，拒绝非法代理、预览调包和系统失败回退', async (t) => {
  const network = mockA2ANetwork(t, card, { ok: true })
  let pac = 'DIRECT'
  const { db, auth, options } = fixture(t, async () => pac)
  const legacy = await register(auth, undefined, token())
  const { proxy, ...old } = legacy
  assert.deepEqual(proxy, { mode: 'off' })
  db.prepare('UPDATE agent_a2a_auth_v1 SET record=?').run(cipher.seal(JSON.stringify(old)))
  const restarted = createRemoteAuth(options)
  assert.deepEqual(restarted.read(old.agentRef), legacy)
  assert.equal((await restarted.fetchFor(legacy, allow)(endpoint, rpc)).ok, true)
  const preview = await auth.discover(owner, origin, undefined, auto)
  let read = false
  await assert.rejects(
    auth.save(owner, { discoveryRef: preview.discoveryRef, alias: '测试' }, () => {
      read = true
      return token()
    })
  )
  assert.equal(read, false)
  const calls = network.gets.length
  for (const address of [
    'socks5://localhost:8080',
    'http://secret:password@127.0.0.1:123',
    'http://proxy:80/path',
    'http://proxy:0',
    '',
  ]) {
    await assert.rejects(
      auth.discover(owner, origin, undefined, { mode: 'manual', address }),
      /代理地址/
    )
    assert.throws(() => auth.setProxy(owner, legacy, { mode: 'manual', address }), /代理地址/)
  }
  for (pac of [
    'SOCKS5 127.0.0.1:5000; DIRECT',
    'PROXY user:secret@127.0.0.1:80',
    '',
    'PROXY :0; DIRECT',
  ]) {
    await assert.rejects(auth.discover(owner, origin, undefined, auto), /代理不可用/)
  }
  for (const resolveProxy of [
    undefined,
    async () => {
      throw Error('secret')
    },
  ]) {
    const noAuto = createRemoteAuth({ ...options, resolveProxy })
    await assert.rejects(
      noAuto.discover(owner, origin, undefined, auto),
      /^Error: 无法自动检测网络代理$/
    )
  }
  assert.equal(network.gets.length, calls)
  assert.equal(network.posts.length, 2)
  assert.throws(() => auth.setProxy({ ...owner, entry: 'phone' }, legacy, auto))
  const revoked = auth.revoke(owner, legacy)
  const changed = auth.setProxy(owner, revoked, auto)
  assert.equal(changed.status, 'revoked')
  assert.equal(changed.credentialRef, undefined)
  assert.throws(() => auth.fetchFor(changed, allow))
})

test('A2A 代理 · 首次试运行期间不能换代理或重绑，撤权仍生效', async (t) => {
  mockA2ANetwork(t, card, { ok: true })
  const { auth } = fixture(t)
  const preview = async () => {
    const { discoveryRef } = await auth.discover(owner, origin)
    return { discoveryRef, alias: '测试' }
  }
  const pending = await auth.save(owner, await preview(), token)
  await assert.rejects(
    auth.trial(owner, pending, allow, async (send) => {
      await send(endpoint, rpc)
      assert.throws(() => auth.setProxy(owner, pending, auto), /远程试运行/)
      await assert.rejects(
        auth.save(owner, { ...(await preview()), replace: pending }, token),
        /远程试运行/
      )
      assert.equal(auth.revoke(owner, pending).status, 'revoked')
      return true
    }),
    /绑定已变更/
  )
  assert.equal(auth.read(pending.agentRef).status, 'revoked')
})

const missing = spawnSync('openssl', ['version']).error?.code === 'ENOENT'
function certificates() {
  writeFileSync(
    join(dir, 'openssl.cnf'),
    [
      '[req]',
      'distinguished_name=dn',
      'prompt=no',
      'x509_extensions=ext',
      '[dn]',
      'CN=calculator.example',
      '[ext]',
      'subjectAltName=DNS:calculator.example,IP:127.0.0.1',
    ].join('\n')
  )
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-config',
      'openssl.cnf',
      '-keyout',
      'key.pem',
      '-out',
      'cert.pem',
    ],
    { cwd: dir, stdio: 'ignore' }
  )
  return { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }
}

const local = '127.0.0.1'
async function listen(t, server) {
  const sockets = new Set()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.listen(0, local)
  await once(server, 'listening')
  t.after(() => {
    for (const socket of sockets) {
      socket.destroy()
    }
    server.close()
  })
  return server.address().port
}

// 两条不同的代理隧道均仅转往本机 TLS 夹具。忽略 CONNECT 请求中的公网 IP，禁止真实直连。
async function proxy(t, port, certs) {
  const state = { requests: [], bytes: [], reject: false, ports: new Set() }
  const server = certs ? https.createServer(certs) : http.createServer()
  server.on('connect', (request, downstream, head) => {
    state.requests.push({ authority: request.url, headers: request.headers })
    if (state.reject) {
      downstream.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      return
    }
    const upstream = net.connect(port, local, () => {
      state.ports.add(upstream.localPort)
      state.onTunnel?.()
      downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.write(head)
      downstream.on('data', (chunk) => state.bytes.push(chunk))
      downstream.pipe(upstream).pipe(downstream)
    })
    for (const socket of [upstream, downstream]) {
      socket.on('error', () => socket.destroy())
    }
    downstream.on('close', () => upstream.destroy())
  })
  state.host = local + ':' + (await listen(t, server))
  return state
}

test(
  'A2A 代理 · 两个实例通过 HTTP 和 HTTPS 隧道并发验证，查询、取消、切换和失败隔离',
  {
    skip: missing && '缺少 openssl',
    timeout: 20000,
  },
  async (t) => {
    const certs = certificates()
    const posts = []
    const publicIP = '93.184.216.34'
    let addresses = [{ family: 4, address: publicIP }]
    t.mock.method(dns, 'lookup', async () => addresses)
    const request = https.request
    const connect = tls.connect
    let direct = 0
    let trustProxy = true
    t.mock.method(https, 'request', (options) => {
      if (options.method === 'CONNECT') {
        assert.equal(options.hostname, local)
        assert.equal(options.rejectUnauthorized, true)
        return request({ ...options, ca: trustProxy ? certs.cert : [] })
      }
      if (!options.agent || !Object.hasOwn(options.agent, 'createConnection')) {
        direct++
        throw Error('禁止真实直连')
      }
      return request(options)
    })
    t.mock.method(tls, 'connect', (options, ...rest) =>
      connect({ ca: certs.cert, ...options }, ...rest)
    )
    let onTask
    const service = https.createServer(certs, async (req, res) => {
      assert.equal(req.socket.servername, 'calculator.example')
      assert.equal(req.headers.host, 'calculator.example')
      res.setHeader('Content-Type', 'application/json')
      if (req.method === 'GET') {
        assert.equal(req.headers.authorization, undefined)
        res.end(JSON.stringify(card))
        return
      }
      let data = ''
      for await (const chunk of req) {
        data += chunk
      }
      const { method, params, id } = JSON.parse(data)
      const text = params.message?.parts[0].text
      posts.push({
        method,
        text,
        authorization: req.headers.authorization,
        port: req.socket.remotePort,
      })
      if (text === 'private-task-text') {
        onTask?.()
      }
      const state = method === 'CancelTask' ? 'CANCELED' : 'WORKING'
      const task = { id: 'task-id', contextId: 'context', status: { state: 'TASK_STATE_' + state } }
      const result = method === 'SendMessage' ? { task } : task
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    })
    const port = await listen(t, service)
    const a = await proxy(t, port)
    const b = await proxy(t, port, certs)
    const manual = { mode: 'manual', address: 'http://' + a.host }
    const pac = []
    const { auth, options, db } = fixture(t, async (url) => {
      pac.push(url)
      return 'HTTPS ' + b.host + '; DIRECT'
    })
    const firstToken = token()
    const secondToken = token()
    const [first, second] = await Promise.all([
      register(auth, manual, firstToken),
      register(auth, auto, secondToken),
    ])
    assert.deepEqual(first.proxy, manual)
    assert.deepEqual(second.proxy, auto)
    assert.equal(a.requests.length, 4)
    assert.equal(b.requests.length, 4)
    assert.equal(posts.length, 2)
    assert.ok(a.ports.has(posts.find((p) => p.authorization === 'Bearer ' + firstToken).port))
    assert.ok(b.ports.has(posts.find((p) => p.authorization === 'Bearer ' + secondToken).port))
    assert.deepEqual(pac, Array(3).fill(origin + '/'))
    const row = db.prepare('SELECT * FROM agent_a2a_auth_v1 WHERE agentRef=?').get(second.agentRef)
    assert.ok(!cipher.open(Buffer.from(row.record)).includes(b.host))
    const scope = { agentRef: 'test-instance', ownerKey: token(), identity: 'first' }
    const authorize = async () => ({
      agentRef: scope.agentRef,
      kind: 'a2a',
      source: 'remote',
      accountRef: first.agentRef + ':' + first.grantRevision,
      revision: 1,
      fingerprint: 'synthetic',
    })
    const runtime = () =>
      createRemoteRuntime({ ...options, auth: createRemoteAuth(options), authorize })
    const { client } = runtime()
    const input = { text: 'private-task-text', requestKey: token(), runId: randomUUID() }
    assert.equal(client.hasActive(scope.agentRef, first), false)
    let active
    onTask = () => {
      active = client.hasActive(scope.agentRef, first)
    }
    assert.equal((await client.send(scope, input)).state, 'working')
    assert.equal(active, true)
    const restarted = runtime().client
    assert.equal(restarted.hasActive(scope.agentRef, first), true)
    assert.equal(restarted.hasActive('other', first), false)
    assert.equal((await restarted.get(scope, input.runId)).state, 'working')
    assert.equal((await restarted.cancel(scope, input.runId)).state, 'cancelled')
    assert.equal(restarted.hasActive(scope.agentRef, first), false)
    assert.deepEqual(
      posts.slice(2).map(({ method }) => method),
      ['SendMessage', 'GetTask', 'CancelTask']
    )
    assert.ok(
      posts.slice(2).every((p) => p.authorization === 'Bearer ' + firstToken && a.ports.has(p.port))
    )
    assert.equal(a.requests.length, 10)
    assert.equal(b.requests.length, 4)

    const before = auth.fetchFor(first, allow)
    const pending = auth.setProxy(owner, first, auto)
    assert.equal(pending.status, 'pending')
    assert.equal(pending.credentialRevision, first.credentialRevision + 1)
    assert.equal(pending.grantRevision, first.grantRevision + 1)
    assert.throws(() => auth.fetchFor(pending, allow))
    await assert.rejects(before(endpoint, rpc))
    await assert.rejects(restarted.get(scope, input.runId))
    const changed = await verified(auth, pending)
    assert.equal(changed.status, 'verified')
    assert.equal(a.requests.length, 10)
    assert.equal(b.requests.length, 6)
    assert.equal(posts.at(-1).authorization, 'Bearer ' + firstToken)
    assert.ok(b.ports.has(posts.at(-1).port))
    assert.deepEqual(auth.read(second.agentRef), second)
    await auth.fetchFor(second, allow)(endpoint, rpc)
    assert.equal(posts.at(-1).authorization, 'Bearer ' + secondToken)
    assert.ok(b.ports.has(posts.at(-1).port))
    assert.equal(b.requests.length, 8)
    for (const route of [a, b]) {
      for (const request of route.requests) {
        assert.equal(request.authority, publicIP + ':443')
        assert.equal(request.headers.host, request.authority)
        assert.equal(request.headers.authorization, undefined)
        assert.equal(request.headers['proxy-authorization'], undefined)
      }
      const raw = Buffer.concat(route.bytes).toString('latin1')
      for (const plain of [
        firstToken,
        secondToken,
        'private-task-text',
        'private-test-text',
        'Bearer ',
      ]) {
        assert.ok(!raw.includes(plain))
      }
    }
    addresses = [{ family: 6, address: '2606:4700:4700::1111' }]
    await auth.discover(owner, origin, undefined, manual)
    assert.equal(a.requests.at(-1).authority, '[2606:4700:4700::1111]:443')
    addresses.push({ family: 4, address: '127.0.0.1' })
    await assert.rejects(auth.discover(owner, origin, undefined, manual), /未许可/)
    assert.equal(a.requests.length, 11)
    addresses = [{ family: 4, address: publicIP }]
    await assert.rejects(
      auth.discover(owner, 'https://wrong.example', undefined, manual),
      /请求失败/
    )
    // 在公开卡片已复核、业务隧道刚建立、尚未提交授权头的窗口内模拟更改绑定。
    let opens = 0
    b.onTunnel = () => {
      if (++opens === 2) {
        auth.setProxy(owner, changed, manual)
      }
    }
    await assert.rejects(auth.fetchFor(changed, allow)(endpoint, rpc), /授权已变更/)
    assert.equal(opens, 2)
    assert.equal(auth.read(changed.agentRef).status, 'pending')
    assert.equal(posts.length, 7)
    const beforeUntrusted = b.requests.length
    trustProxy = false
    await assert.rejects(
      auth.discover(owner, origin, undefined, auto),
      /^Error: 远程服务代理连接失败$/
    )
    assert.equal(b.requests.length, beforeUntrusted)
    trustProxy = true
    a.reject = b.reject = true
    await assert.rejects(
      auth.discover(owner, origin, undefined, manual),
      /^Error: 远程服务代理连接失败$/
    )
    await assert.rejects(
      auth.fetchFor(second, allow)(endpoint, rpc),
      /^Error: 远程服务代理连接失败$/
    )
    assert.equal(direct, 0)
    assert.equal(posts.length, 7)
  }
)
