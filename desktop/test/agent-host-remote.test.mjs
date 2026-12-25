import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { buildSync } from 'esbuild'
import { cipher, mockA2ANetwork } from './a2a-outbound-fixture.mjs'
import { until } from './agent-fixture.mjs'

const dir = mkdtempSync(join(tmpdir(), 'cowork-agent-host-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const outfile = join(dir, 'host.cjs')
buildSync({
  stdin: {
    contents: `export { createDesktopAgents } from './src/agents/desktop-host'
    export { phoneWorkspaces } from './src/agents/phone'
    export { agentCard } from './src/a2a/card'
    export { TaskStore } from './src/tasks/store'`,
    resolveDir: process.cwd(),
  },
  outfile,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  bundle: true,
})
const { createDesktopAgents, phoneWorkspaces, agentCard, TaskStore } = createRequire(
  import.meta.url
)(outfile)
const origin = 'https://service.example.com'
const task = { id: 'private-task-id', contextId: 'private-context-id' }
const question = '请帮我核对这笔订单'
const supplement = '订单编号 15242'
const clarification = '请补充订单编号'
const answer = '已核对，订单信息一致'
const remote = (state) => state.agents.find((a) => a.source === 'remote')
const message = (text) => ({
  messageId: 'private-agent-id',
  role: 'ROLE_AGENT',
  contextId: task.contextId,
  parts: [{ text }],
})

async function setup(t, extra = {}) {
  const data = mkdtempSync(join(dir, 'profile-'))
  const db = new DatabaseSync(':memory:')
  const codec = () => cipher
  const store = new TaskStore(db, codec)
  const token = randomBytes(32).toString('base64url')
  const card = agentCard(origin, '7.2.0')
  card.supportedInterfaces[0].tenant = 'team-x'
  const net = mockA2ANetwork(t, card, {
    task: {
      ...task,
      status: { state: 'TASK_STATE_INPUT_REQUIRED', message: message(clarification) },
    },
  })
  const options = {
    data,
    principal: 'computer',
    codexHome: data,
    locateCodex: async () => assert.fail('不应启动本地 Codex'),
    localDsh: async () => assert.fail('不应启动本地 DSH'),
    network: async () => assert.fail('不应使用 Codex 代理'),
    rooms: { list: () => [] },
    codec,
    write: writeFileSync,
    enabled: () => true,
    connected: () => false,
    invalidate() {},
    accepted() {},
    changed() {},
    confirm: async () => assert.fail('远程发送必须经过专用审批'),
    choose: async () => undefined,
    workspaces: phoneWorkspaces(join(data, 'phone')),
    ...extra,
    history: { incomingStore: () => store, ...extra.history },
  }
  let host = createDesktopAgents(options)
  async function restart() {
    await host.close()
    host = createDesktopAgents(options)
  }
  t.after(async () => {
    await host.close()
    db.close()
  })

  async function call(command, ok = true) {
    const response = await host.call(command)
    const wire = JSON.stringify(response)
    for (const privateValue of [
      token,
      task.id,
      task.contextId,
      'credentialRef',
      'bindingRef',
      'continuationRef',
    ]) {
      assert.equal(wire.includes(privateValue), false, '桌面响应不应包含凭据或内部标识')
    }
    assert.equal(response.ok, ok, command.op + ' ' + (response.error ?? ''))
    return response
  }
  const status = async () => (await call({ op: 'status' })).state
  const approve = async (text, expectedPosts, decision = 'allowOnce') => {
    const request = await until(async () => (await status()).approvals[0])
    assert.equal(request.agentRef, agentRef)
    assert.equal(request.action, 'outboundText')
    assert.ok(request.destination.includes(origin))
    assert.equal(request.text, text)
    assert.equal(net.posts.length, expectedPosts)
    const { runId, approvalId } = request
    await call({ op: 'decide', runId, approvalId, decision })
    return runId
  }
  function verifyStorage() {
    for (const file of readdirSync(data, { withFileTypes: true })) {
      if (file.isFile()) {
        const bytes = readFileSync(join(data, file.name))
        for (const value of [
          token,
          task.id,
          task.contextId,
          question,
          clarification,
          supplement,
          answer,
        ]) {
          assert.equal(bytes.includes(value), false, file.name + ' 不应有明文凭据、任务标识或消息')
        }
      }
    }
    for (const { headers } of net.gets) {
      assert.ok(!headers.has('cookie') && !headers.has('authorization'))
    }
    for (const { headers, body, options } of net.posts) {
      assert.ok(headers.get('Authorization') === 'Bearer ' + token)
      assert.equal(options.path, '/a2a')
      assert.equal(body.params.tenant, 'team-x')
      assert.equal(JSON.stringify(body).includes(token), false)
    }
  }

  assert.equal((await status()).outbound, false)
  const { preview } = await call({ op: 'discover', address: origin })
  assert.equal(preview.endpoint, origin + '/a2a')
  assert.deepEqual(preview.skills, ['只读分析'])
  const { state } = await call({
    op: 'saveRemote',
    discoveryRef: preview.discoveryRef,
    label: '订单助手',
    alias: '测试凭据',
    token,
  })
  const pending = remote(state)
  assert.equal(pending.status, 'pending')
  assert.equal(pending.remote.status, 'pending')
  assert.equal(pending.canDelegate, false)
  assert.equal(net.gets.length, 2)
  const { agentRef } = pending
  await call({ op: 'trial', agentRef, text: question }, false)
  assert.equal((await call({ op: 'setOutbound', enabled: true })).state.outbound, true)
  await call({ op: 'probe', agentRef }, false)
  assert.equal(net.posts.length, 0)
  return {
    get host() {
      return host
    },
    restart,
    agentRef,
    call,
    status,
    approve,
    net,
    verifyStorage,
    token,
  }
}

test('桌面远程 Agent · 试运行逐次确认，首轮验证成功从 pending 转为 ready，补充只发送新文字', async (t) => {
  const { agentRef, call, status, approve, net, verifyStorage } = await setup(t)
  await call({ op: 'trial', agentRef, text: question })
  const runId = await approve(question, 0)
  const ready = await until(async () => {
    const state = await status()
    return remote(state).status === 'ready' && state
  })
  assert.equal(remote(ready).remote.status, 'verified')
  assert.equal(remote(ready).canDelegate, true)
  assert.equal(ready.runs[0].runId, runId)
  assert.equal(ready.runs[0].state, 'inputRequired')
  assert.equal(ready.runs[0].answer, clarification)
  assert.equal(ready.runs[0].canSupplement, true)
  assert.deepEqual(net.posts[0].body.params.message.parts, [{ text: question }])
  net.result = {
    task: {
      ...task,
      status: { state: 'TASK_STATE_COMPLETED' },
      artifacts: [{ artifactId: 'a', parts: [{ text: answer }] }],
    },
  }
  await call({ op: 'supplement', runId, text: supplement })
  const next = await approve(supplement, 1)
  assert.notEqual(next, runId)
  const final = await until(async () => {
    const state = await status()
    return state.runs[0].state === 'completed' && state
  })
  assert.equal(final.runs[0].runId, next)
  assert.equal(final.runs[0].answer, answer)
  assert.equal(final.runs[1].canSupplement, false)
  assert.equal(final.approvals.length, 0)
  await call({ op: 'supplement', runId, text: '重复补充' }, false)
  assert.deepEqual(
    net.posts.map((p) => p.body.method),
    ['SendMessage', 'SendMessage']
  )
  const sent = net.posts[1].body.params.message
  assert.equal(sent.taskId, task.id)
  assert.equal(sent.contextId, task.contextId)
  assert.deepEqual(sent.parts, [{ text: supplement }])
  assert.equal(JSON.stringify(net.posts[1].body).includes(question), false)
  verifyStorage()
})

test('桌面远程 Agent · 拒绝试运行零发送，鉴权失败不授予委托且不回显敏感响应', async (t) => {
  const { agentRef, call, status, approve, net, verifyStorage, token } = await setup(t)
  await call({ op: 'trial', agentRef, text: question })
  await approve(question, 0, 'deny')
  const denied = await until(async () => {
    const state = await status()
    return state.runs[0].state === 'rejected' && state
  })
  assert.equal(remote(denied).remote.status, 'pending')
  assert.equal(net.posts.length, 0)
  net.status = 401
  net.result = { message: message(token) }
  await call({ op: 'trial', agentRef, text: question })
  await approve(question, 0)
  const failed = await until(async () => {
    const state = await status()
    return remote(state).remote.status === 'authRequired' && state
  })
  assert.equal(remote(failed).canDelegate, false)
  await nextTurn()
  await call({ op: 'trial', agentRef, text: question }, false)
  assert.equal(net.posts.length, 1)
  verifyStorage()
})

test('桌面远程 Agent · 重启后不重发，关闭出站后可查单和取消但禁止新发送', async (t) => {
  const { agentRef, call, status, approve, net, verifyStorage, restart } = await setup(t)
  await call({ op: 'trial', agentRef, text: question })
  const runId = await approve(question, 0)
  await until(async () => remote(await status()).status === 'ready')
  await call({ op: 'query', runId: task.id }, false)
  net.result = net.result.task
  const queried = await call({ op: 'query', runId })
  assert.equal(queried.state.runs[0].canCancel, true)
  assert.deepEqual(net.posts[1].body.params, { id: task.id, tenant: 'team-x', historyLength: 0 })
  await call({ op: 'setOutbound', enabled: false })
  const count = net.gets.length
  await restart()
  assert.equal(remote(await status()).status, 'ready')
  assert.equal(net.gets.length, count)
  await call({ op: 'trial', agentRef, text: '停发后不能继续发送' }, false)
  await call({ op: 'supplement', runId, text: '停发后不能补充' }, false)
  assert.equal(net.posts.length, 2)
  await call({ op: 'query', runId })
  assert.equal(net.posts.at(-1).body.method, 'GetTask')
  net.result = { ...task, status: { state: 'TASK_STATE_CANCELED' } }
  const { state } = await call({ op: 'cancel', runId })
  assert.equal(state.runs[0].state, 'cancelled')
  assert.equal(state.runs[0].canCancel, false)
  assert.equal(state.runs[0].canQuery, false)
  assert.equal(state.runs[0].canSupplement, false)
  await call({ op: 'cancel', runId }, false)
  assert.deepEqual(
    net.posts.map((p) => p.body.method),
    ['SendMessage', 'GetTask', 'GetTask', 'CancelTask']
  )
  verifyStorage()
})

async function verified(t, options) {
  const h = await setup(t, options)
  const { agentRef, call, approve, status, net } = h
  net.result = { message: message(answer) }
  await call({ op: 'trial', agentRef, text: question })
  await approve(question, 0)
  await until(async () => remote(await status()).status === 'ready')
  return h
}

test('群聊出站 · 授权没有附带外发许可，审批拒绝和中途撤权零发送，重新授权仅发送新私信', async (t) => {
  const id = 'a'.repeat(32),
    project = 'orders',
    principal = 'BB222222',
    self = 'AA111111'
  const room = {
    id,
    project,
    self,
    seed: 'test',
    signer: 'test',
    directory: {
      entries: [self, principal].map((device) => ({ device, name: device, key: device })),
    },
  }
  const card = { id, project, root: dir, title: '订单确认', allowed: [], autoRead: false }
  const records = new Map()
  const { host, agentRef, call, approve, net, status, verifyStorage } = await verified(t, {
    rooms: { list: () => [card], get: () => room, allow() {}, reserveAgent() {} },
    connected: () => true,
    confirm: async () => true,
    history: { get: (_, id) => records.get(id) },
  })
  const grant = async (mode, revision) =>
    (await call({ op: 'groupGrant', groupId: id, principal, revision, mode, agentRef })).state
      .groups[0].members[0].revision
  const run = (text, agentRevision, extra = {}) => {
    const request = randomBytes(16).toString('hex')
    records.set(request, { id: request, type: 'task', text, peer: principal, ...extra })
    return host.router.enqueue(
      { room: id, project, id: request, text, device: principal, agentRevision, ...extra },
      () => {},
      () => {}
    )
  }
  const first = await grant('remoteText', 0)
  assert.equal((await run('图片禁止发送', first, { image: 'fake' })).kind, 'manual')
  const rejected = run(question, first)
  await approve(question, 1, 'deny')
  assert.equal((await rejected).kind, 'manual')
  const revoked = run(question, first)
  const request = await until(async () => (await status()).approvals[0])
  assert.ok(request.source.includes(principal))
  const second = await grant('off', first)
  assert.equal((await revoked).kind, 'manual')
  await call(
    { op: 'decide', runId: request.runId, approvalId: request.approvalId, decision: 'allowOnce' },
    false
  )
  const next = await grant('remoteText', second)
  assert.equal((await run('旧消息', first)).kind, 'manual')
  const response = run(supplement, next)
  await approve(supplement, 1)
  assert.equal((await response).text, '已回复 · ' + answer)
  assert.deepEqual(net.posts.at(-1).body.params.message.parts, [{ text: supplement }])
  assert.equal(net.posts.length, 2)
  const { revision } = remote(await status())
  const { state } = await call({
    op: 'setProxy',
    agentRef,
    revision,
    proxy: { mode: 'manual', address: '7897' },
  })
  assert.equal(state.groups[0].members[0].mode, 'off')
  assert.equal((await run('换代理前的群授权', next)).kind, 'manual')
  assert.equal(net.posts.length, 2)
  verifyStorage()
})

async function authorizedPhone(t) {
  const h = await verified(t)
  const { host, agentRef, call, status } = h
  const bridge = host.phones.host()
  const device = {
    id: 'e'.repeat(64),
    boundAt: 12345,
    account: '12',
    kind: 'iPhone',
    pairing: randomUUID(),
  }
  const request = (data = {}) =>
    bridge.handle({
      type: 'request',
      device,
      request: { op: 'agents', protocol: 'remoteTextV1', ts: Date.now(), action: 'list', ...data },
    })
  await bridge.handle({ type: 'sync', devices: [device] })
  const first = await status()
  const { targetId } = first.phone.targets.find((row) => row.agentRef === agentRef)
  assert.deepEqual((await request()).items, [])
  await call({
    op: 'phoneGrant',
    update: {
      id: device.id,
      boundAt: device.boundAt,
      revision: 0,
      grants: [{ targetId, mode: 'execute' }],
    },
  })
  const { epoch, items } = await request()
  assert.equal(items.length, 1)
  return { ...h, bridge, device, request, epoch, targetId }
}

test('手机出站 · 修改远程代理使旧授权失效，重新试运行后不自动恢复', async (t) => {
  const { agentRef, request, epoch, targetId, status, approve, net, call } =
    await authorizedPhone(t)
  const before = remote(await status())
  const change = (revision, proxy) => call({ op: 'setProxy', agentRef, revision, proxy })
  const { state } = await change(before.revision, { mode: 'manual', address: '7897' })
  assert.deepEqual(remote(state).proxy, { mode: 'manual', address: 'http://127.0.0.1:7897' })
  assert.equal(remote(state).canDelegate, false)
  assert.equal(remote(state).remote.status, 'pending')
  const start = () =>
    request({ action: 'start', text: supplement, targetId, epoch, ticket: randomUUID() })
  assert.ok((await start()).error)
  assert.equal(net.posts.length, 1)
  await change(remote(state).revision, { mode: 'off' })
  await call({ op: 'trial', agentRef, text: question })
  await approve(question, 1)
  await until(async () => remote(await status()).status === 'ready')
  assert.deepEqual((await request()).items, [])
  assert.ok((await start()).error)
  assert.equal(net.posts.length, 2)
})

test('手机出站 · 桌面登记和设备授权后，只有配对设备能批准本次发送，解绑后不可再发', async (t) => {
  const { bridge, request, epoch, targetId, status, net, verifyStorage, call } =
    await authorizedPhone(t)
  const ticket = randomUUID()
  await request({ action: 'start', text: supplement, targetId, epoch, ticket })
  const approval = await until(async () => (await request()).job?.approval)
  assert.equal(approval.text, supplement)
  const desktop = await status()
  assert.deepEqual(desktop.approvals, [])
  assert.equal(desktop.runs[0].entry, 'phone')
  await call(
    {
      op: 'decide',
      runId: desktop.runs[0].runId,
      approvalId: approval.approvalId,
      decision: 'allowOnce',
    },
    false
  )
  assert.equal(net.posts.length, 1)
  await request({ action: 'decide', ticket, epoch, approvalId: approval.approvalId, allow: true })
  await until(async () => (await request()).job?.state === 'completed')
  assert.equal((await request()).job.text, answer)
  assert.deepEqual(net.posts.at(-1).body.params.message.parts, [{ text: supplement }])
  await bridge.handle({ type: 'sync', devices: [] })
  assert.equal((await request()).error, 'denied')
  verifyStorage()
})

test('手机出站 · 停发后原设备仍可查单和取消，不能新发、补充或继续已撤销的授权', async (t) => {
  const { request, epoch, targetId, device, call, net, verifyStorage } = await authorizedPhone(t)
  net.result = {
    task: {
      ...task,
      status: { state: 'TASK_STATE_INPUT_REQUIRED', message: message(clarification) },
    },
  }
  const ticket = randomUUID()
  await request({ action: 'start', text: question, targetId, epoch, ticket })
  const { approvalId } = await until(async () => (await request()).job?.approval)
  await request({ action: 'decide', ticket, epoch, approvalId, allow: true })
  await until(async () => (await request()).job?.canSupplement)
  const { state } = await call({ op: 'setOutbound', enabled: false })
  assert.deepEqual(state.phone.targets, [])
  const page = await request()
  assert.equal(page.job?.canQuery, true)
  assert.equal(page.job.canSupplement, false)
  assert.equal(page.items[0].mode, 'view')
  for (const again of [true, false]) {
    const blocked = await request({
      action: 'start',
      text: supplement,
      targetId,
      epoch,
      ticket: randomUUID(),
      supplement: again,
    })
    assert.equal(blocked.error, 'denied')
  }
  assert.equal((await request({ action: 'query', epoch, ticket: randomUUID() })).error, 'expired')
  net.result = net.result.task
  const checked = await request({ action: 'query', epoch, ticket })
  assert.equal(checked.job.state, 'inputRequired')
  assert.equal(checked.job.canSupplement, false)
  net.result = { ...task, status: { state: 'TASK_STATE_CANCELED' } }
  const cancelled = await request({ action: 'cancel', epoch, ticket })
  assert.equal(cancelled.job.state, 'cancelled')
  assert.equal(cancelled.job.canQuery, false)
  await call({
    op: 'phoneGrant',
    update: { id: device.id, boundAt: device.boundAt, revision: 1, grants: [] },
  })
  assert.equal((await request({ action: 'query', epoch, ticket })).error, 'expired')
  await call({ op: 'setOutbound', enabled: true })
  assert.deepEqual((await request()).items, [])
  assert.deepEqual(
    net.posts.map((p) => p.body.method),
    ['SendMessage', 'SendMessage', 'GetTask', 'CancelTask']
  )
  verifyStorage()
})
