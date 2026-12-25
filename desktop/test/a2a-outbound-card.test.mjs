import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import https from 'node:https'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { buildSync } from 'esbuild'

const tmp = mkdtempSync(join(tmpdir(), 'cowork-card-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
const outfile = join(tmp, 'card.cjs')
buildSync({
  stdin: {
    contents: "export * from './src/agents/a2a/card'; export { agentCard } from './src/a2a/card'",
    resolveDir: process.cwd(),
  },
  outfile,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  bundle: true,
})
const { discoverAgentCard, negotiateAgentCard, agentCard } = createRequire(import.meta.url)(outfile)
const host = 'service.example.com'
const origin = 'https://' + host
const cardUrl = origin + '/.well-known/agent-card.json'
const card = () => agentCard(origin, '7.2.0')
const ipv4 = { address: '93.184.216.34', family: 4 }
const ipv6 = { address: '2606:4700:4700::1111', family: 6 }

// 真实 SDK 解析，DNS 与 HTTPS 全部用进程内替身，不允许本机网络例外。
function network(t) {
  const state = {
    records: [ipv4],
    lookups: [],
    requests: [],
    sent: 0,
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    bytes: [Buffer.from(JSON.stringify(card()))],
    peer: {},
  }
  t.mock.method(dns, 'lookup', async (name, options) => {
    state.lookups.push({ name, options })
    return state.records
  })
  t.mock.method(https, 'request', (options) => {
    state.requests.push(options)
    const req = new EventEmitter()
    req.destroy = () => {}
    req.end = () => {
      state.sent++
      const res = Readable.from(state.bytes)
      res.statusCode = state.status
      res.headers = state.headers
      res.complete = true
      req.emit('response', res)
    }
    queueMicrotask(() => {
      const socket = Object.assign(new EventEmitter(), {
        remoteAddress: options.hostname,
        remotePort: 443,
        authorized: true,
        ...state.peer,
      })
      req.emit('socket', socket)
      socket.emit('secureConnect')
    })
    return req
  })
  return state
}

test('R01 按公开标准入口发现本项目卡片，支持自定义路径，不带凭据且不取图标', async (t) => {
  const net = network(t)
  const data = { ...card(), iconUrl: 'https://other.example.com/icon.svg' }
  net.bytes = [Buffer.from(JSON.stringify(data))]
  const result = await discoverAgentCard(host)
  assert.equal(result.name, data.name)
  assert.equal(result.version, '7.2.0')
  assert.equal(result.cardUrl, cardUrl)
  assert.equal(result.protocolVersion, '1.0')
  assert.equal(result.endpoint, origin + '/a2a')
  assert.equal(result.tenant, undefined)
  assert.equal(result.bearerScheme, 'clientToken')
  assert.deepEqual(result.skills, [{ id: 'readonly-analysis', name: '只读分析' }])
  assert.equal('iconUrl' in result, false)
  assert.equal(net.sent, 1)
  const [options] = net.requests
  assert.equal(net.lookups[0].name, host)
  assert.equal(net.lookups[0].options.all, true)
  assert.equal(options.method, 'GET')
  assert.equal(options.agent, false)
  assert.equal(options.servername, host)
  assert.equal(options.hostname, ipv4.address)
  assert.equal(options.port, 443)
  assert.equal(options.rejectUnauthorized, true)
  assert.equal(options.path, '/.well-known/agent-card.json')
  assert.deepEqual(options.headers, {
    Host: host,
    Accept: 'application/json',
    'Accept-Encoding': 'identity',
  })
  net.records = [ipv6]
  const custom = await discoverAgentCard(origin + '/custom/published.json')
  assert.equal(net.requests[1].path, '/custom/published.json')
  assert.equal(net.requests[1].hostname, ipv6.address)
  assert.notEqual(custom.bindingDigest, result.bindingDigest)
})

test('R01 跳过不支持的协议，按声明顺序选择同源接口和对应租户', () => {
  const data = card()
  const item = data.supportedInterfaces[0]
  data.supportedInterfaces = [
    { ...item, protocolBinding: 'GRPC' },
    { ...item, protocolVersion: '0.3' },
    { ...item, url: origin + '/rpc/v4', tenant: 'Team-A' },
    { ...item, url: origin + '/rpc/v5' },
  ]
  const initial = negotiateAgentCard(cardUrl, data)
  assert.equal(initial.protocolBinding, 'JSONRPC')
  assert.equal(initial.endpoint, origin + '/rpc/v4')
  assert.equal(initial.tenant, 'Team-A')
  data.name = '同一个服务的新名称'
  const renamed = negotiateAgentCard(cardUrl, data)
  assert.equal(renamed.bindingDigest, initial.bindingDigest)
  assert.notEqual(renamed.cardDigest, initial.cardDigest)
  data.supportedInterfaces[2].tenant = 'Team-B'
  assert.notEqual(negotiateAgentCard(cardUrl, data).bindingDigest, initial.bindingDigest)
  data.supportedInterfaces.splice(2)
  assert.throws(() => negotiateAgentCard(cardUrl, data), /同源/)
  data.supportedInterfaces = [{ ...item, url: 'https://other.example.com/rpc' }]
  assert.throws(() => negotiateAgentCard(cardUrl, data), /同源/)
  data.supportedInterfaces = [{ ...item, tenant: 'team\n1' }]
  assert.throws(() => negotiateAgentCard(cardUrl, data), /字段/)
})

test('R01 只返回同时支持文本输入输出和单一 Bearer 的技能，校验技能级覆盖', () => {
  const data = card()
  const skill = data.skills[0]
  data.defaultInputModes = ['image/png']
  data.defaultOutputModes = ['application/json']
  assert.throws(() => negotiateAgentCard(cardUrl, data), /纯文本/)
  const plain = { ...skill, id: 'text', inputModes: ['text/plain'], outputModes: ['text/plain'] }
  data.securitySchemes.key = { apiKeySecurityScheme: { location: 'header', name: 'api-token' } }
  const both = { schemes: { clientToken: { list: [] }, key: { list: [] } } }
  data.skills.push(
    plain,
    { ...plain, id: 'bad', securityRequirements: [both] },
    { ...plain, id: 'image', outputModes: ['image/png'] }
  )
  data.securityRequirements.unshift(both)
  assert.deepEqual(
    negotiateAgentCard(cardUrl, data).skills.map((s) => s.id),
    ['text']
  )
  data.securityRequirements = [both]
  assert.throws(() => negotiateAgentCard(cardUrl, data), /Bearer/)
  data.securityRequirements = [{ schemes: { clientToken: { list: ['admin'] } } }]
  assert.throws(() => negotiateAgentCard(cardUrl, data), /Bearer/)
})

test('R01 拒绝必需扩展、重复技能、不可满足的认证和 SDK 会宽松转换的畸形字段', () => {
  const data = card()
  data.capabilities.extensions = [{ uri: 'https://example.com/ext', required: true }]
  assert.throws(() => negotiateAgentCard(cardUrl, data), /必需扩展/)
  data.capabilities.extensions[0].required = false
  assert.ok(negotiateAgentCard(cardUrl, data))
  data.skills.push(data.skills[0])
  assert.throws(() => negotiateAgentCard(cardUrl, data), /重复/)
  for (const changed of [
    { name: 42 },
    { version: '' },
    { securityRequirements: [] },
    { securitySchemes: { clientToken: { httpAuthSecurityScheme: { scheme: 'Basic' } } } },
    { securitySchemes: { clientToken: { httpAuthSecurityScheme: { scheme: ['Bearer'] } } } },
    { capabilities: { extensions: [{ uri: 'x', required: 0 }] } },
  ]) {
    assert.throws(() => negotiateAgentCard(cardUrl, { ...card(), ...changed }))
  }
})

test('R01 不允许地址携带认证、查询、片段、非 HTTPS、非默认端口或本地名称', async (t) => {
  const net = network(t)
  for (const input of [
    'http://' + host,
    'https://user:secret@' + host,
    'https://@' + host,
    origin + '?key=secret',
    origin + '#anchor',
    origin + ':8443/card',
    '127.1',
    'https://[::1]',
    'localhost',
    'metadata.google.internal',
    'printer.local',
    '0x7f000001',
  ]) {
    await assert.rejects(discoverAgentCard(input))
  }
  assert.deepEqual(net.lookups, [])
  assert.deepEqual(net.requests, [])
})

test('R01 每轮重查 DNS，混合结果、私网、保留网段、IPv4 映射与元数据地址都不发起连接', async (t) => {
  const net = network(t)
  await discoverAgentCard(host)
  for (const address of [
    '10.0.0.1',
    '100.64.1.2',
    '127.1.2.3',
    '172.31.0.1',
    '169.254.169.254',
    '192.168.1.1',
    '192.0.2.8',
    '168.63.129.16',
    '224.0.0.1',
    '::1',
    '::ffff:127.0.0.1',
    '64:ff9b::7f00:1',
    'fe80::1',
    'fd00::1',
    '2001:db8::1',
    '2002:7f00:1::',
    '3fff::1',
  ]) {
    net.records = [ipv4, { address, family: address.includes(':') ? 6 : 4 }]
    await assert.rejects(discoverAgentCard(host), /未许可/)
  }
  net.records = []
  await assert.rejects(discoverAgentCard(host), /未许可/)
  assert.equal(net.sent, 1)
  assert.equal(net.requests.length, 1)
})

test('R01 发出 GET 前再次核对证书、实际连接 IP 和端口', async (t) => {
  const net = network(t)
  for (const peer of [
    { authorized: false },
    { remoteAddress: '127.0.0.1' },
    { remotePort: 9443 },
  ]) {
    net.peer = peer
    await assert.rejects(discoverAgentCard(host), /身份不匹配/)
  }
  assert.equal(net.sent, 0)
})

test('R01 拒绝跳转、压缩内容、超长分块、错误编码和无效 JSON，不重试请求', async (t) => {
  const net = network(t)
  net.status = 302
  net.headers.location = 'https://other.example.com/card'
  await assert.rejects(discoverAgentCard(host), /重定向/)
  net.status = 200
  net.headers['content-encoding'] = 'gzip'
  await assert.rejects(discoverAgentCard(host), /未压缩/)
  delete net.headers['content-encoding']
  net.bytes = [Buffer.alloc(256 * 1024), Buffer.from('extra')]
  await assert.rejects(discoverAgentCard(host), /大小限制/)
  net.bytes = [Buffer.from([0xff])]
  await assert.rejects(discoverAgentCard(host), /编码/)
  net.bytes = [Buffer.from('{')]
  await assert.rejects(discoverAgentCard(host), /有效的 JSON/)
  assert.equal(net.sent, 5)
})

test('R01 取消发生在 DNS 返回前时不再发送请求', async (t) => {
  const net = network(t)
  const controller = new AbortController()
  const pending = discoverAgentCard(host, controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.deepEqual(net.requests, [])
})
