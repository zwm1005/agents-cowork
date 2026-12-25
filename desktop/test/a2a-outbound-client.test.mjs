import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { buildSync } from 'esbuild'
import { actor, admin, api, collect, fixture, remote, until } from './agent-fixture.mjs'

const dir = mkdtempSync(join(tmpdir(), 'cowork-a2a-client-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const outfile = join(dir, 'client.cjs')
buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: "export * from './src/agents/a2a/client'; export * from './src/agents/adapters/a2a'",
  },
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile,
})
const { A2ATextClient, createA2ADriver } = createRequire(import.meta.url)(outfile)
const key = randomBytes(32)
const vault = () => ({
  seal(value) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), body])
  },
  open(envelope) {
    const cipher = createDecipheriv('aes-256-gcm', key, envelope.subarray(0, 12))
    cipher.setAuthTag(envelope.subarray(12, 28))
    return Buffer.concat([cipher.update(envelope.subarray(28)), cipher.final()]).toString('utf8')
  },
})
const endpoint = 'https://knowledge.example/other/rpc'
const scope = { agentRef: 'remote', ownerKey: api.ownerKey(actor()), identity: 'remote-v1' }
const taskId = 'private-task-id'
const contextId = 'private-context-id'
const text = '只发送这段已核实的文字'
const input = (continuationRef) => ({
  runId: randomUUID(),
  requestKey: api.digest(randomUUID()),
  text,
  continuationRef,
})
const msg = (text) => ({
  messageId: 'agent-message',
  role: 'ROLE_AGENT',
  contextId,
  parts: [{ text }],
})
const task = (state, text) => ({
  id: taskId,
  contextId,
  status: {
    state: 'TASK_STATE_' + state,
    ...(state === 'INPUT_REQUIRED' ? { message: msg(text) } : {}),
  },
  ...(state === 'COMPLETED' ? { artifacts: [{ artifactId: 'result', parts: [{ text }] }] } : {}),
})
function setup(t, reply) {
  const base = fixture(t)
  const calls = []
  const connection = {
    agentRef: 'remote',
    endpointRevision: 1,
    credentialRevision: 1,
    discovery: {
      endpoint,
      tenant: 'tenant-A',
      protocolBinding: 'JSONRPC',
      protocolVersion: '1.0',
      name: '知识库',
      version: '2',
      bindingDigest: 'verified',
    },
    async fetchImpl(url, init) {
      const request = JSON.parse(init.body)
      calls.push({ url, headers: new Headers(init.headers), ...request })
      const result = await reply(request, calls.length)
      return result instanceof Response
        ? result
        : Response.json({ jsonrpc: '2.0', id: request.id, result })
    },
  }
  const options = { db: base.db, vault, connect: () => connection }
  const client = new A2ATextClient(options)
  const service = new api.UnifiedAgentService({
    ...base.setup,
    remote: createA2ADriver(client, { initialDelayMs: 1, maxPolls: 3 }),
    validateRefs: async (ctx, req, access) =>
      client.canContinue(
        {
          agentRef: req.agentRef,
          ownerKey: api.ownerKey(ctx),
          identity: access.identity,
        },
        req.continuationRef,
        api.digest([api.ownerKey(ctx), req.requestId])
      ),
  })
  return { ...base, service, calls, connection, options, client }
}

test('A2A 文本客户端 · SDK 走受限 POST 及已选租户，只提交确认过的文字，直接回复不创建任务', async (t) => {
  const { client, calls, file } = setup(t, () => ({ message: msg('直接答复') }))
  const req = input()
  const result = await client.send(scope, req)
  assert.equal(result.state, 'completed')
  assert.equal(result.text, '直接答复')
  assert.equal(result.canQuery, false)
  const [call] = calls
  assert.equal(call.url, endpoint)
  assert.equal(call.headers.get('A2A-Version'), '1.0')
  assert.equal(call.headers.get('Content-Type'), 'application/json')
  assert.equal(call.method, 'SendMessage')
  assert.equal(call.jsonrpc, '2.0')
  assert.equal(call.params.tenant, 'tenant-A')
  assert.deepEqual(call.params.message, {
    role: 'ROLE_USER',
    parts: [{ text }],
    messageId: call.params.message.messageId,
  })
  assert.deepEqual(call.params.configuration, {
    returnImmediately: true,
    historyLength: 0,
    acceptedOutputModes: ['text/plain'],
  })
  const wire = JSON.stringify(call)
  for (const value of [req.requestKey, req.runId, scope.ownerKey, scope.identity]) {
    assert.equal(wire.includes(value), false)
  }
  assert.equal((await client.get(scope, req.runId)).state, 'completed')
  await assert.rejects(client.send(scope, req))
  assert.equal(calls.length, 1)
  for (const secret of [text, contextId, '直接答复', call.params.message.messageId, endpoint]) {
    assert.equal(readFileSync(file).includes(secret), false)
  }
})

test('A2A 文本客户端 · 重启后仅原主体及绑定可查单，查询不取历史，不转发旧任务内容', async (t) => {
  const { client, calls, options, connection, file } = setup(t, (_req, n) =>
    n === 1
      ? { task: task('SUBMITTED') }
      : { ...task('COMPLETED', '已处理'), history: [msg('私有历史')] }
  )
  const req = input()
  const first = await client.send(scope, req)
  assert.deepEqual(first, { state: 'submitted', seq: 2, canQuery: true })
  const restored = new A2ATextClient(options)
  await assert.rejects(restored.get(scope, taskId))
  await assert.rejects(
    restored.get({ ...scope, ownerKey: api.ownerKey(actor('phone')) }, req.runId)
  )
  await assert.rejects(restored.cancel({ ...scope, identity: 'other' }, req.runId))
  connection.credentialRevision++
  await assert.rejects(restored.get(scope, req.runId))
  connection.credentialRevision--
  assert.equal(calls.length, 1)
  const result = await restored.get(scope, req.runId)
  assert.equal(result.text, '已处理')
  assert.equal(result.state, 'completed')
  assert.equal(calls[1].method, 'GetTask')
  assert.deepEqual(calls[1].params, { id: taskId, historyLength: 0, tenant: 'tenant-A' })
  assert.equal((await restored.cancel(scope, req.runId)).state, 'completed')
  assert.equal(calls.length, 2)
  for (const secret of [text, taskId, contextId, '已处理', '私有历史']) {
    assert.equal(readFileSync(file).includes(secret), false)
  }
})

test('A2A 文本客户端 · 逐次审批，补充只限原主体和原任务，不接受原生任务号或并发重放', async (t) => {
  const { service, calls, client, prompts } = setup(t, (_req, n) =>
    n === 1
      ? { task: task('INPUT_REQUIRED', '请补充编号') }
      : { task: task('COMPLETED', '补充已处理') }
  )
  const who = actor()
  const initial = await service.run(who, remote('first'))
  const first = await until(() => prompts[0])
  assert.equal(calls.length, 0)
  await service.decide(admin, initial.runId, first.request.approvalId, 'allowOnce')
  const events = await collect(service, who, initial)
  assert.equal(events.at(-1).state, 'inputRequired')
  assert.equal(events.at(-1).text, '请补充编号')
  const { continuationRef } = client.status(scope, initial.runId)
  assert.ok(continuationRef && continuationRef !== taskId)
  const supplement = { ...remote('new'), text: '新编号', continuationRef }
  await assert.rejects(service.run(who, { ...supplement, continuationRef: taskId }))
  await assert.rejects(service.run(actor('group', 'other'), supplement))
  await assert.rejects(client.send(scope, { ...input(), taskId }))
  const next = await service.run(who, supplement)
  const second = await until(() => prompts[1])
  assert.equal(calls.length, 1)
  await service.decide(admin, next.runId, second.request.approvalId, 'allowOnce')
  const result = await collect(service, who, next)
  assert.equal(result.at(-1).state, 'completed')
  assert.equal(result.at(-1).text, '补充已处理')
  assert.deepEqual(calls[1].params.message, {
    role: 'ROLE_USER',
    parts: [{ text: '新编号' }],
    messageId: calls[1].params.message.messageId,
    taskId,
    contextId,
  })
  assert.notEqual(calls[0].params.message.messageId, calls[1].params.message.messageId)
  await assert.rejects(service.run(who, { ...supplement, requestId: 'again' }))
  await assert.rejects(client.send(scope, input(continuationRef)))
  assert.equal(calls.length, 2)
})

test('A2A 文本客户端 · 无编号断线不重发，有编号断线只追查原任务且遵守轮询上限', async (t) => {
  const { client, calls, options } = setup(t, () => {
    throw Error('响应中断')
  })
  const req = input()
  assert.equal((await client.send(scope, req)).state, 'unknown')
  const restarted = new A2ATextClient(options)
  await assert.rejects(restarted.send(scope, { ...req, runId: randomUUID() }))
  assert.equal((await restarted.get(scope, req.runId)).canQuery, false)
  assert.equal(calls.length, 1)
  for (const recover of [true, false]) {
    const flow = setup(t, (_req, n) => {
      if (n === 1) {
        return { task: task('WORKING') }
      }
      if (n === 3 && recover) {
        return task('COMPLETED', '查询完成')
      }
      throw Error('查询中断')
    })
    const who = actor()
    const run = await flow.service.run(who, remote())
    const prompt = await until(() => flow.prompts[0])
    await flow.service.decide(admin, run.runId, prompt.request.approvalId, 'allowOnce')
    const events = await collect(flow.service, who, run)
    assert.equal(events.at(-1).state, recover ? 'completed' : 'unknown')
    assert.deepEqual(
      flow.calls.map((c) => c.method),
      ['SendMessage', ...Array(recover ? 2 : 3).fill('GetTask')]
    )
  }
})

test('A2A 文本客户端 · 取消失败时查原任务，迟到查询和重复取消不能覆盖终态', async (t) => {
  const { client, calls } = setup(t, (_req, n) => {
    if (n === 1) {
      return { task: task('WORKING') }
    }
    if (n === 2) {
      throw Error('不支持取消')
    }
    return task('COMPLETED', '实际已完成')
  })
  const req = input()
  await client.send(scope, req)
  const result = await client.cancel(scope, req.runId)
  assert.equal(result.state, 'completed')
  assert.deepEqual(
    calls.map((c) => c.method),
    ['SendMessage', 'CancelTask', 'GetTask']
  )
  const pending = Promise.withResolvers()
  const flow = setup(t, (_req, n) =>
    n === 1 ? { task: task('SUBMITTED') } : n === 2 ? pending.promise : task('CANCELED')
  )
  await flow.client.send(scope, req)
  const late = flow.client.get(scope, req.runId)
  await until(() => flow.calls.length === 2)
  assert.equal((await flow.client.cancel(scope, req.runId)).state, 'cancelled')
  pending.resolve(task('COMPLETED', '不应覆盖取消'))
  assert.equal((await late).state, 'cancelled')
  assert.equal((await flow.client.cancel(scope, req.runId)).state, 'cancelled')
  assert.equal(flow.calls.length, 3)
})

test('A2A 文本客户端 · 拒绝远端复用其他主体的任务号，拒绝 SDK 强制转换和多种互斥内容', async (t) => {
  const flow = setup(t, () => ({ task: task('WORKING') }))
  const first = input()
  await flow.client.send(scope, first)
  const other = { ...scope, ownerKey: api.ownerKey(actor('group', 'peer2')) }
  const second = input()
  const result = await flow.client.send(other, second)
  assert.equal(result.state, 'unknown')
  assert.equal(result.canQuery, false)
  await flow.client.cancel(other, second.runId)
  assert.equal(flow.calls.length, 2)
  for (const body of [
    { message: { ...msg(''), parts: [{ text: 42 }] } },
    { message: { ...msg(''), parts: [{ text: '混合', url: 'https://knowledge.example/other' }] } },
    { task: { ...task('WORKING'), id: 42 } },
    { task: task('WORKING'), message: msg('冲突') },
  ]) {
    const malformed = setup(t, () => body)
    const outcome = await malformed.client.send(scope, input())
    assert.equal(outcome.state, 'unknown')
    assert.equal(outcome.text, undefined)
  }
})

test('A2A 文本客户端 · 区分服务待认证和凭据过期，拒绝错任务、非文本和非 Agent 回复', async (t) => {
  for (const status of [401, 403]) {
    const { client } = setup(t, () => new Response('私有详情', { status }))
    const result = await client.send(scope, input())
    assert.equal(result.state, 'authRequired')
    assert.equal(result.problem, 'credentials')
  }
  const { client } = setup(t, () => ({ task: task('AUTH_REQUIRED') }))
  assert.equal((await client.send(scope, input())).problem, 'agentAuth')
  const mismatch = setup(t, (_req, n) =>
    n === 1 ? { task: task('WORKING') } : { ...task('COMPLETED', '其他任务'), id: 'other' }
  )
  const req = input()
  await mismatch.client.send(scope, req)
  assert.equal((await mismatch.client.get(scope, req.runId)).state, 'unknown')
  for (const message of [
    { ...msg('拒绝'), role: 'ROLE_USER' },
    { ...msg('拒绝'), parts: [{ url: 'https://knowledge.example/secret' }] },
    { ...msg('拒绝'), parts: [{ data: { private: true } }] },
  ]) {
    const unsupported = setup(t, () => ({ message }))
    const result = await unsupported.client.send(scope, input())
    assert.equal(result.text, undefined)
    assert.equal(result.problem, 'unsupportedContent')
  }
})
