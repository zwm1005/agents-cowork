import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { buildSync } from 'esbuild'
import { AgentCard, SendMessageRequest } from '@a2a-js/sdk'
import { ClientFactory, JsonRpcTransportFactory } from '@a2a-js/sdk/client'
import { api, collect, until } from './agent-fixture.mjs'
import { randomUUID } from 'node:crypto'
import { cipher, mockA2ANetwork } from './a2a-outbound-fixture.mjs'

const dir = mkdtempSync(join(tmpdir(), 'cowork-outbound-auth-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const outfile = join(dir, 'auth.cjs')
buildSync({
  stdin: {
    contents: `export * from './src/agents/a2a/auth'
    export { agentCard } from './src/a2a/card'
    export { createRemoteRuntime } from './src/agents/a2a/runtime'
    export { createAgentRegistry } from './src/agents/registry'`,
    resolveDir: process.cwd(),
  },
  outfile,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  bundle: true,
})
const { createRemoteAuth, agentCard, createRemoteRuntime, createAgentRegistry } = createRequire(
  import.meta.url
)(outfile)
const actor = { entry: 'local', scopeId: 'settings', principal: 'admin', grantRevision: 1 }
const origin = 'https://service.example.com'
const endpoint = origin + '/a2a'
const token = randomBytes(32).toString('base64url')
const inboundToken = randomBytes(32).toString('base64url')
const inboundDigest = createHash('sha256').update(inboundToken).digest('hex')
const message = { role: 'ROLE_USER', messageId: 'user-1', parts: [{ text: '天气如何' }] }
const good = {
  message: {
    role: 'ROLE_AGENT',
    messageId: 'bot-1',
    contextId: 'ctx-1',
    parts: [{ text: '晴天' }],
  },
}
const allow = () => true
const rpc = (params = { message }, method = 'SendMessage') => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'A2A-Version': '1.0' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
})
function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const net = mockA2ANetwork(t, agentCard(origin, '7.2.0'), good)
  const options = {
    db,
    vault() {
      if (net.locked) {
        throw Error('private diagnostic: ' + token)
      }
      return cipher
    },
    inboundDigests: () => [inboundDigest],
    authorizeSettings: (ctx) => ctx.scopeId === 'settings',
    now: () => net.now,
  }
  const auth = createRemoteAuth(options)
  async function register(secret = token, replace) {
    const { discoveryRef } = await auth.discover(actor, origin)
    return auth.save(actor, { discoveryRef, alias: '测试密钥', replace }, () => secret)
  }
  async function verify(pending) {
    return auth.trial(
      actor,
      pending ?? (await register()),
      allow,
      async (send) => (await send(endpoint, rpc())).ok
    )
  }
  return { db, net, auth, options, register, verify }
}

test('R02 只有电脑主人能确认卡片，预览引用绑定主体、时效、单次消费和真实目标', async (t) => {
  const { auth, net, db } = fixture(t)
  await assert.rejects(auth.discover({ ...actor, entry: 'phone' }, origin))
  assert.equal(net.gets.length, 0)
  const first = await auth.discover(actor, origin)
  const input = { discoveryRef: first.discoveryRef, alias: '服务密钥' }
  await assert.rejects(auth.save({ ...actor, principal: 'other' }, input, () => token))
  net.now += 120001
  await assert.rejects(auth.save(actor, input, () => token))
  const second = await auth.discover(actor, origin)
  input.discoveryRef = second.discoveryRef
  net.card.supportedInterfaces[0].url = origin + '/new'
  second.discovery.endpoint = origin + '/new'
  let asked = false
  await assert.rejects(
    auth.save(actor, input, () => {
      asked = true
      return token
    })
  )
  net.card.supportedInterfaces[0].url = endpoint
  await assert.rejects(auth.save(actor, input, () => token))
  assert.equal(asked, false)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agent_a2a_auth_v1').get().n, 0)
  assert.equal(net.posts.length, 0)
})

test('R02 公开取卡不带凭据，密文可恢复，待验证实例须经真实 SDK 一次性文本试跑', async (t) => {
  const { auth, register, net, db, options } = fixture(t)
  net.card.supportedInterfaces[0].tenant = 'tenant-a'
  const pending = await register()
  assert.equal(pending.status, 'pending')
  assert.throws(() => auth.fetchFor(pending, allow))
  await assert.rejects(auth.trial(actor, pending, allow, async () => true))
  assert.equal(JSON.stringify(pending).includes(token), false)
  const row = db.prepare('SELECT * FROM agent_a2a_auth_v1').get()
  for (const field of ['record', 'secret']) {
    assert.equal(Buffer.from(row[field]).includes(Buffer.from(token)), false)
    assert.equal(Buffer.from(row[field]).includes(Buffer.from(origin)), false)
  }
  const bound = await auth.trial(actor, pending, allow, async (fetchImpl) => {
    const client = await new ClientFactory({
      transports: [new JsonRpcTransportFactory({ fetchImpl })],
    }).createFromAgentCard(AgentCard.fromJSON(net.card))
    const payload = SendMessageRequest.fromJSON({
      tenant: 'tenant-a',
      message,
      configuration: {
        historyLength: 0,
        acceptedOutputModes: ['text/plain'],
        returnImmediately: true,
      },
    })
    const reply = await client.sendMessage(payload)
    await assert.rejects(client.sendMessage(payload))
    return reply.parts[0].content.value === '晴天'
  })
  assert.equal(bound.status, 'verified')
  assert.ok(bound.grantRevision > pending.grantRevision)
  assert.deepEqual(createRemoteAuth(options).read(bound.agentRef), bound)
  assert.equal(net.posts.length, 1)
  const sent = net.posts[0]
  assert.equal(sent.options.path, '/a2a')
  assert.equal(sent.headers.get('Authorization'), 'Bearer ' + token)
  assert.equal(sent.headers.get('A2A-Version'), '1.0')
  assert.equal(sent.body.params.tenant, 'tenant-a')
  assert.ok(
    net.gets.every(({ headers }) => !headers.has('Cookie') && !headers.has('Authorization'))
  )
})

test('R02 入站令牌、令牌摘要、非法头和锁定的密钥库一律拒绝，错误不回显密钥', async (t) => {
  const { register, net, db } = fixture(t)
  await assert.rejects(register(inboundToken), /入站/)
  await assert.rejects(register(inboundDigest), /入站/)
  await assert.rejects(register(token + '\nextra'), /格式/)
  net.locked = true
  await assert.rejects(register(), (error) => !error.message.includes(token))
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agent_a2a_auth_v1').get().n, 0)
  assert.equal(net.posts.length, 0)
})

test('R02 换凭据提升修订并重置验证，旧授权、密文移植和迟到确认无法提交', async (t) => {
  const { auth, net, verify, register, db } = fixture(t)
  const first = await verify()
  const oldFetch = auth.fetchFor(first, allow)
  const second = await register('rotated-token', first)
  assert.equal(second.status, 'pending')
  assert.notEqual(second.credentialRef, first.credentialRef)
  assert.ok(second.credentialRevision > first.credentialRevision)
  assert.ok(second.grantRevision > first.grantRevision)
  assert.equal(second.endpointRevision, first.endpointRevision)
  await assert.rejects(oldFetch(endpoint, rpc()))
  await assert.rejects(register('another-token', first))
  const active = await verify(second)
  assert.equal(net.posts.at(-1).headers.get('Authorization'), 'Bearer rotated-token')
  const other = await register('separate-token')
  const row = db
    .prepare('SELECT secret FROM agent_a2a_auth_v1 WHERE agentRef=?')
    .get(other.agentRef)
  db.prepare('UPDATE agent_a2a_auth_v1 SET secret=? WHERE agentRef=?').run(
    row.secret,
    active.agentRef
  )
  await assert.rejects(auth.fetchFor(active, allow)(endpoint, rpc()))
  assert.equal(net.posts.length, 2)
})

test('R02 仅改显示名继续调用，服务换址后冻结并清除密钥，重新绑定需再次确认', async (t) => {
  const { auth, verify, net, register, db } = fixture(t)
  const first = await verify()
  const send = auth.fetchFor(first, allow)
  net.card.name = '新名字'
  assert.ok((await send(endpoint, rpc())).ok)
  net.card.supportedInterfaces[0].url = origin + '/moved'
  await assert.rejects(send(endpoint, rpc()))
  const changed = auth.read(first.agentRef)
  assert.equal(changed.status, 'changed')
  assert.ok(changed.endpointRevision > first.endpointRevision)
  assert.equal(db.prepare('SELECT secret FROM agent_a2a_auth_v1').get().secret, null)
  assert.equal(net.posts.length, 2)
  const pending = await register('new-host-token', changed)
  assert.equal(pending.discovery.endpoint, origin + '/moved')
  assert.equal(pending.status, 'pending')
  assert.throws(() => auth.fetchFor(first, allow))
})

test('R02 受限 POST 不接受其他地址、方法、租户、凭据头、历史和非文本部分', async (t) => {
  const { auth, net, verify } = fixture(t)
  const bound = await verify()
  const send = auth.fetchFor(bound, allow)
  const before = net.gets.length
  await assert.rejects(send(origin + '/other', rpc()))
  for (const init of [
    { ...rpc(), method: 'GET' },
    { ...rpc(), headers: { ...rpc().headers, Authorization: 'Bearer supplied' } },
    rpc({ message, tenant: 'other' }),
    rpc({ message: { ...message, parts: [{ data: {} }] } }),
    rpc({ message, metadata: { context: 'private' } }),
    rpc({ id: 't', historyLength: 2 }, 'GetTask'),
    rpc({}, 'ListTasks'),
  ]) {
    await assert.rejects(send(endpoint, init))
  }
  assert.equal(net.gets.length, before)
  assert.equal(net.posts.length, 1)
})

test('R02 TLS 握手期间撤权时零提交，发出后撤权阻止回传，旧授权不恢复', async (t) => {
  const { auth, net, verify } = fixture(t)
  const bound = await verify()
  let authorized = true
  const send = auth.fetchFor(bound, () => authorized)
  net.beforeSend = () => {
    authorized = false
  }
  await assert.rejects(send(endpoint, rpc()))
  assert.equal(net.posts.length, 1)
  net.beforeSend = undefined
  authorized = true
  net.afterSend = () => auth.revoke(actor, bound)
  await assert.rejects(send(endpoint, rpc()))
  assert.equal(net.posts.length, 2)
  assert.equal(auth.read(bound.agentRef).status, 'revoked')
  await assert.rejects(send(endpoint, rpc()))
  assert.equal(net.posts.length, 2)
})

test('R02 认证失效暂停实例，拒绝跳转、限流不重试，敏感响应不回显', async (t) => {
  const { auth, net, verify } = fixture(t)
  const active = await verify()
  const send = auth.fetchFor(active, allow)
  net.status = 307
  await assert.rejects(send(endpoint, rpc()), /重定向/)
  net.status = 429
  assert.equal((await send(endpoint, rpc())).status, 429)
  net.status = 200
  net.result = { message: { parts: [{ text: token }] } }
  await assert.rejects(send(endpoint, rpc()), /敏感/)
  net.status = 401
  const response = await send(endpoint, rpc())
  assert.equal(response.status, 401)
  assert.equal((await response.text()).includes(token), false)
  assert.equal(auth.read(active.agentRef).status, 'authRequired')
  await assert.rejects(send(endpoint, rpc()))
  assert.equal(net.posts.length, 5)
})

test('R02 + X02 绑定凭据并验证后，统一服务审批出站，SDK 在同一租户发起、查单、取消', async (t) => {
  const { db, options, net, auth, register } = fixture(t)
  net.card.supportedInterfaces[0].tenant = 'team-x'
  const pending = await register()
  const ctx = { entry: 'group', scopeId: 'group', principal: 'peer', grantRevision: 1 }
  const ownerKey = api.ownerKey(ctx)
  let access
  const runtime = createRemoteRuntime({
    db,
    vault: options.vault,
    auth,
    authorize: async (scope) => {
      if (
        scope.ownerKey !== ownerKey ||
        scope.identity !== access.identity ||
        scope.agentRef !== access.agent.agentRef
      ) {
        return
      }
      return registry.resolve(ctx, scope.agentRef)
    },
  })
  const registry = createAgentRegistry({
    authorizeSettings: options.authorizeSettings,
    confirm: async () => true,
    drivers: { a2a: runtime.registration },
  })
  const { agentRef } = registry.settings.register(actor, {
    kind: 'a2a',
    label: '研发助手',
    source: 'remote',
    bindingRef: pending.agentRef,
  })
  assert.notEqual(agentRef, pending.agentRef)
  assert.equal(await registry.resolve(ctx, agentRef), undefined)
  const verified = await auth.trial(
    actor,
    pending,
    allow,
    async (send) => (await send(endpoint, rpc({ tenant: 'team-x', message }))).ok
  )
  assert.equal((await registry.settings.probe(actor, agentRef)).status, 'ready')
  const agent = await registry.resolve(ctx, agentRef)
  const target = runtime.destination(agent)
  assert.equal(target.endpoint, endpoint)
  const identity = api.digest([ownerKey, agentRef, agent.fingerprint])
  access = {
    mode: 'remoteText',
    identity,
    destination: target.endpoint,
    agent,
    allowed: agent.features,
  }
  const prompts = []
  const service = new api.UnifiedAgentService({
    journal: new api.RunJournal(db),
    drivers: {},
    remote: runtime.run,
    authorize: async () => ((await registry.resolve(ctx, agentRef)) ? [access] : []),
    isOwner: options.authorizeSettings,
    notifyOwner: (_run, _ctx, request) => prompts.push(request),
  })
  const run = await service.run(ctx, {
    target: 'remoteText',
    requestId: 'msg',
    agentRef,
    text: '确认过的文字',
  })
  const prompt = await until(() => prompts[0])
  assert.equal(net.posts.length, 1)
  await service.decide(actor, run.runId, prompt.approvalId, 'allowOnce')
  const events = await collect(service, ctx, run)
  assert.equal(events.at(-1).text, '晴天')
  const scope = { agentRef, ownerKey, identity }
  const runId = randomUUID()
  const task = { id: 'external-task', contextId: 'ctx', status: { state: 'TASK_STATE_WORKING' } }
  net.result = { task }
  assert.equal(
    (await runtime.client.send(scope, { runId, requestKey: api.digest(runId), text: '查原任务' }))
      .state,
    'working'
  )
  net.result = task
  assert.equal((await runtime.client.get(scope, runId)).state, 'working')
  task.status.state = 'TASK_STATE_CANCELED'
  assert.equal((await runtime.client.cancel(scope, runId)).state, 'cancelled')
  assert.deepEqual(
    net.posts.map((p) => p.body.method),
    ['SendMessage', 'SendMessage', 'SendMessage', 'GetTask', 'CancelTask']
  )
  for (const post of net.posts) {
    assert.equal(post.headers.get('Authorization'), 'Bearer ' + token)
    assert.equal(post.body.params.tenant, 'team-x')
    assert.equal(JSON.stringify(post.body).includes(ownerKey), false)
  }
  auth.revoke(actor, verified)
  assert.throws(() => runtime.destination(agent))
  await assert.rejects(runtime.client.get(scope, runId))
  assert.equal(net.posts.length, 5)
})
