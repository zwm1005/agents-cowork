import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { buildSync } from 'esbuild'
import { ClientFactory, JsonRpcTransportFactory } from '@a2a-js/sdk/client'
import {
  SendMessageRequest,
  GetTaskRequest,
  CancelTaskRequest,
  ListTasksRequest,
  TaskState,
} from '@a2a-js/sdk'

const dir = mkdtempSync(join(tmpdir(), 'cowork-a2a-transport-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const outfile = join(dir, 'server.cjs')
buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents:
      "export { listenA2A } from './src/a2a/server';export { RpcFault } from './src/a2a/contract'",
  },
  outfile,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  minify: true,
  bundle: true,
})
const { listenA2A, RpcFault } = createRequire(import.meta.url)(outfile)

const input = {
  message: { messageId: 'm-1', role: 'ROLE_USER', parts: [{ text: '求和' }, { text: '19 和 23' }] },
}
const rpc = (method, params) => ({ jsonrpc: '2.0', method, params, id: '请求-1' })
const snapshot = {
  task: {
    id: 't-1',
    contextId: 'c-1',
    state: 'COMPLETED',
    revision: 3,
    artifact: { id: 'a-1', text: '42' },
    updatedAt: 1700000000000,
    runId: 'never-public',
    workItemId: 'never-public',
  },
  history: [{ role: 'user', messageId: 'm-1', text: '求和\n19 和 23' }],
}
async function fixture(t, api = {}, publicOrigin) {
  const secret = randomBytes(32).toString('base64url')
  const service = await listenA2A({
    port: 0,
    publicOrigin,
    version: '1.2.3',
    authenticate: (key) =>
      key === secret ? { valid: () => true, principal: 'never-public', ...api } : undefined,
  })
  t.after(() => service.close())
  const base = 'http://127.0.0.1:' + service.port
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    authorization: 'Bearer ' + secret,
    'a2a-version': '1.0',
  }
  function post(body, extra = {}, signal) {
    return fetch(base + '/a2a', {
      method: 'POST',
      headers: { ...headers, ...extra },
      signal,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  }
  async function call(method, params) {
    const response = await post(rpc(method, params))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.jsonrpc, '2.0')
    assert.equal(body.id, '请求-1')
    assert.doesNotMatch(JSON.stringify(body), /never-public/)
    return body
  }
  return { service, base, card: base + '/.well-known/agent-card.json', headers, post, call }
}

test('A2A S01 · 官方 JS SDK 从卡片发现 1.0，四种操作按标准封装并区分直接回复', async (t) => {
  const calls = []
  const { base, headers } = await fixture(t, {
    send: async (msg, immediate, _signal, len) => {
      calls.push([msg.text, immediate, len])
      return msg.text === '你能做什么？'
        ? { direct: { text: '只读分析', messageId: 'direct', contextId: 'c-1' } }
        : snapshot
    },
    get: (id, len) => {
      if (id !== 't-1') {
        throw new RpcFault(-32001)
      }
      calls.push([id, len])
      return { ...snapshot, history: len === 0 ? [] : snapshot.history }
    },
    list: (filter) => ({ items: [snapshot], total: 1 }),
    cancel: async () => {
      throw new RpcFault(-32002)
    },
  })
  const client = await new ClientFactory({
    transports: [
      new JsonRpcTransportFactory({
        fetchImpl(url, opts) {
          assert.equal(String(url), base + '/a2a')
          const h = new Headers(opts.headers)
          h.set('authorization', headers.authorization)
          return fetch(url, { ...opts, headers: h })
        },
      }),
    ],
  }).createFromUrl(base)
  const direct = await client.sendMessage(
    SendMessageRequest.fromJSON({
      message: { ...input.message, parts: [{ text: '你能做什么？' }] },
    })
  )
  assert.equal(direct.messageId, 'direct')
  assert.equal(direct.parts[0].content.value, '只读分析')
  const t1 = await client.sendMessage(
    SendMessageRequest.fromJSON({
      ...input,
      configuration: { returnImmediately: true, historyLength: 0 },
    })
  )
  assert.equal(t1.status.state, TaskState.TASK_STATE_COMPLETED)
  assert.equal(t1.artifacts[0].parts[0].content.value, '42')
  assert.equal(
    (await client.getTask(GetTaskRequest.fromJSON({ id: 't-1', historyLength: 0 }))).history.length,
    0
  )
  assert.deepEqual(calls, [
    ['你能做什么？', false, undefined],
    ['求和\n19 和 23', true, 0],
    ['t-1', 0],
  ])
  assert.equal((await client.listTasks(ListTasksRequest.fromJSON({}))).tasks.length, 1)
  await assert.rejects(
    client.getTask(GetTaskRequest.fromJSON({ id: 'missing' })),
    (e) => e.envelopeCode === -32001
  )
  await assert.rejects(
    client.cancelTask(CancelTaskRequest.fromJSON({ id: 't-1' })),
    (e) => e.envelopeCode === -32002
  )
})

test('A2A S04 · 列表缺省无产物，空页与零历史、时间筛选、状态和分页传递正确', async (t) => {
  const queries = []
  const { call } = await fixture(t, {
    list(query) {
      queries.push(query)
      return query.cursor
        ? { items: [], total: 0 }
        : { items: [snapshot], total: 3, cursor: 'opaque' }
    },
    get() {
      return {
        task: {
          ...snapshot.task,
          state: 'INPUT_REQUIRED',
          artifact: undefined,
          statusText: '请输入数字。',
        },
        history: [],
      }
    },
  })
  const { result: page } = await call('ListTasks', {})
  assert.equal(page.pageSize, 50)
  assert.equal(page.totalSize, 3)
  assert.equal(page.nextPageToken, 'opaque')
  assert.ok(!('artifacts' in page.tasks[0]))
  const { result: included } = await call('ListTasks', {
    includeArtifacts: true,
    status: 'TASK_STATE_COMPLETED',
    historyLength: 0,
    statusTimestampAfter: '2026-01-01T08:00:00.123001+08:00',
    contextId: 'c-1',
    pageSize: 100,
  })
  assert.equal(included.tasks[0].artifacts[0].parts[0].text, '42')
  assert.deepEqual(queries[1], {
    includeArtifacts: true,
    state: 'COMPLETED',
    historyLength: 0,
    after: Date.parse('2026-01-01T00:00:00.124Z'),
    contextId: 'c-1',
    limit: 100,
    cursor: undefined,
  })
  assert.deepEqual((await call('ListTasks', { pageToken: 'opaque' })).result, {
    tasks: [],
    pageSize: 50,
    totalSize: 0,
    nextPageToken: '',
  })
  const { result: task } = await call('GetTask', { id: 't-1' })
  assert.deepEqual(task.status.message, {
    messageId: 't-1:3',
    contextId: 'c-1',
    taskId: 't-1',
    role: 'ROLE_AGENT',
    parts: [{ text: '请输入数字。' }],
  })
})

test('A2A X01/X03 · 仅开放发现与 RPC，卡片地址固定、支持缓存校验、端口冲突与关停', async (t) => {
  await assert.rejects(listenA2A({ port: 0, publicOrigin: 'http://example.org/' }))
  const { service, base, card, post } = await fixture(t, {}, 'https://example.org:443')
  const found = await fetch(card)
  assert.deepEqual(await found.json(), service.card)
  assert.equal(service.card.supportedInterfaces[0].url, 'https://example.org/a2a')
  assert.doesNotMatch(JSON.stringify(service.card), /never-public|127\.0\.0\.1/)
  const tag = found.headers.get('etag')
  assert.ok(tag)
  assert.equal((await fetch(card, { headers: { 'if-none-match': tag } })).status, 304)
  assert.equal((await fetch(card, { headers: { origin: 'https://example.org' } })).status, 403)
  const badHost = await new Promise((resolve, reject) => {
    request(card, { headers: { host: 'untrusted.invalid' } }, (res) => {
      res.resume()
      resolve(res.statusCode)
    })
      .on('error', reject)
      .end()
  })
  assert.equal(badHost, 403)
  for (const path of ['/dispatch', '/a2a', '/', '/.well-known/agent-card.json?poisoned=yes']) {
    assert.equal((await fetch(base + path)).status, 404)
  }
  const denied = await post({}, { authorization: 'Bearer unrelated' })
  assert.equal(denied.status, 401)
  assert.equal(denied.headers.get('www-authenticate'), 'Bearer')
  assert.equal((await post({}, { 'content-type': 'text/plain' })).status, 415)
  assert.equal((await post('字'.repeat(90000))).status, 413)
  await assert.rejects(listenA2A({ port: service.port }), (e) => e.code === 'EADDRINUSE')
  await service.close()
  const fresh = await listenA2A({ port: service.port, version: '1.2.4', authenticate: () => {} })
  t.after(() => fresh.close())
  assert.notEqual((await fetch(card)).headers.get('etag'), tag)
})

test('A2A S06 · 协议/参数和策略负例在 SDK 强转或进入执行器前拒绝，异常不含内部信息', async (t) => {
  let sends = 0
  const { call, post } = await fixture(t, {
    send() {
      sends++
      throw Error('never-public')
    },
    get() {
      throw Error('never-public')
    },
  })
  assert.equal((await (await post('{')).json()).error.code, -32700)
  assert.equal((await (await post({ id: 0 })).json()).error.code, -32600)
  assert.equal((await (await post([{ id: 0 }])).json()).error.code, -32600)
  for (const version of ['', '0.3', '1.1']) {
    const value = await (await post(rpc('SendMessage', input), { 'a2a-version': version })).json()
    assert.equal(value.error.code, -32009)
  }
  for (const [method, params, expected] of [
    ['Unrecognized', {}, -32601],
    ['GetTask', { id: 'x' }, -32603],
    ['GetTask', { id: 33 }, -32602],
    ['SendStreamingMessage', input, -32004],
    ['SubscribeToTask', { id: 't' }, -32004],
    ['GetExtendedAgentCard', {}, -32004],
    ['GetTaskPushNotificationConfig', {}, -32003],
    ['ListTaskPushNotificationConfigs', {}, -32003],
    ['CreateTaskPushNotificationConfig', {}, -32003],
    ['DeleteTaskPushNotificationConfig', {}, -32003],
    ['CancelTask', { id: ' ' }, -32602],
  ]) {
    assert.equal((await call(method, params)).error.code, expected)
  }
  for (const query of [
    { pageSize: 101 },
    { pageSize: 0 },
    { pageSize: '25' },
    { historyLength: -1 },
    { includeArtifacts: 1 },
    { status: 'UNKNOWN' },
    { statusTimestampAfter: '2026-02-31T01:00:00Z' },
  ]) {
    assert.equal((await call('ListTasks', query)).error.code, -32602)
  }
  for (const [patch, expected] of [
    [{ parts: [{ text: 'x', raw: 'Zg==' }] }, -32602],
    [{ parts: [{ url: 'file:///never-public' }] }, -32005],
    [{ parts: [{ data: { x: 42 } }] }, -32005],
    [{ parts: [{ text: 'x', mediaType: 'image/png' }] }, -32005],
    [{ parts: [{ text: 'x'.repeat(65537) }] }, -32602],
    [{ parts: [] }, -32602],
    [{ role: 'ROLE_AGENT' }, -32602],
    [{ device: 'evil' }, -32602],
  ]) {
    assert.equal(
      (await call('SendMessage', { message: { ...input.message, ...patch } })).error.code,
      expected
    )
  }
  for (const [configuration, expected] of [
    [{ taskPushNotificationConfig: {} }, -32003],
    [{ returnImmediately: 'false' }, -32602],
    [{ acceptedOutputModes: ['image/png'] }, -32005],
    [{ workspace: '/never-public' }, -32602],
  ]) {
    assert.equal((await call('SendMessage', { ...input, configuration })).error.code, expected)
  }
  assert.equal(sends, 0)
})

test(
  'A2A S02/X02 · 同步等待断连能释放，中途撤权后不返回已产生的结果',
  { timeout: 5000 },
  async (t) => {
    let allowed = true
    const called = Promise.withResolvers()
    const aborted = Promise.withResolvers()
    const { post } = await fixture(t, {
      valid: () => allowed,
      async send(msg, immediate, signal) {
        if (msg.messageId === 'first') {
          called.resolve()
          signal.addEventListener('abort', () => aborted.resolve(), { once: true })
          await aborted.promise
        }
        allowed = false
        return snapshot
      },
    })
    const abort = new AbortController()
    const first = post(
      rpc('SendMessage', { message: { ...input.message, messageId: 'first' } }),
      {},
      abort.signal
    )
    await called.promise
    abort.abort()
    await assert.rejects(first, (e) => e.name === 'AbortError')
    await aborted.promise
    allowed = true
    const denied = await post(rpc('SendMessage', input))
    assert.equal(denied.status, 403)
    assert.equal(await denied.text(), '')
  }
)

test('A2A · 兼容 ProtoJSON 原字段名，丢弃未声明扩展，拒绝歧义，校验分块总长', async (t) => {
  const calls = []
  const { post, call, base, headers } = await fixture(t, {
    send: async (msg, immediate, signal, len) => {
      calls.push({ msg, immediate, len })
      return snapshot
    },
  })
  const response = await fetch(base + '/a2a/', {
    method: 'POST',
    headers,
    body: JSON.stringify(
      rpc('SendMessage', {
        message: {
          role: 'ROLE_USER',
          message_id: 'future',
          parts: [{ text: 'hello', media_type: 'text/plain' }],
          future: 'unknown',
        },
        metadata: { workspace: 'never-public', device: 'never-public' },
        future: true,
        configuration: { history_length: 0, return_immediately: true },
      })
    ),
  })
  assert.equal((await response.json()).result.task.id, 't-1')
  assert.deepEqual(calls, [
    {
      msg: {
        messageId: 'future',
        text: 'hello',
        taskId: undefined,
        contextId: undefined,
        referenceTaskIds: undefined,
      },
      immediate: true,
      len: 0,
    },
  ])
  assert.equal(
    (await call('SendMessage', { message: { ...input.message, message_id: 'other' } })).error.code,
    -32602
  )
  assert.equal((await call('ListTasks', { page_size: 100, pageSize: 1 })).error.code, -32602)
  const chunked = await new Promise((resolve, reject) => {
    const r = request(base + '/a2a', { headers, method: 'POST' }, (res) => {
      res.resume()
      resolve(res.statusCode)
    })
    r.on('error', reject)
    for (let i = 0; i < 5; i++) {
      r.write('x'.repeat(65536))
    }
    r.end()
  })
  assert.equal(chunked, 413)
  assert.equal(calls.length, 1)
})
