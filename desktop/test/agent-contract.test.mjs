import { test } from 'node:test'
import assert from 'node:assert/strict'
import { actor, admin, collect, fixture, local, remote, until } from './agent-fixture.mjs'

test('四类本机驱动共用契约，授权中未开放的功能不可见', async (t) => {
  const { service, grants, runs } = fixture(t)
  const group = actor()
  const list = await service.list(group)
  assert.deepEqual(
    list.map((agent) => agent.agentRef),
    ['codex', 'claude', 'acp', 'dsh', 'remote']
  )
  for (const agent of list) {
    assert.deepEqual(Object.keys(agent).sort(), ['agentRef', 'features', 'kind', 'label'])
    assert.equal(agent.features.includes('shared'), false)
  }
  for (const kind of ['codex', 'dsh', 'claude', 'acp']) {
    const req = local('request-' + kind, kind)
    const events = await collect(service, group, service.run(group, req))
    assert.deepEqual(
      events.map((e) => e.seq),
      [1, 2, 3, 4]
    )
    assert.equal(events.at(-1).text, kind)
  }
  assert.equal(runs.length, 4)
  grants[0].allowed = ['approval']
  assert.equal(
    (await service.list(group)).some((g) => g.kind === 'codex'),
    false
  )
  await assert.rejects(service.run(group, local('again')))
})
test('手机仅批准可完整展示的文件操作，脱敏和超长内容不产生审批', async (t) => {
  const results = []
  const { service } = fixture(t, {
    drivers: {
      codex: async (input) => {
        for (const value of ['token=demo-value', 'x'.repeat(8193), '可核对的修改']) {
          results.push(await input.approve(value))
        }
        return { state: 'completed', answer: { outcome: 'answer', text: '已完成' } }
      },
    },
  })
  const ctx = actor('phone')
  const { runId } = await service.run(ctx, local())
  for await (const e of service.events(ctx, runId, 0)) {
    if (e.kind === 'approval') {
      assert.equal(e.summary, '可核对的修改')
      await service.decide(ctx, runId, e.approvalId, 'allowOnce')
    }
  }
  assert.deepEqual(results, [false, false, true])
})

test('拒绝消息注入命令、目录、凭据、身份和未授权引用，错误入口不占用请求编号', async (t) => {
  const { service, claims, runs } = fixture(t)
  const ctx = actor()
  for (const invalid of [
    { ...local(), root: '/tmp' },
    { ...local(), workspaceRef: 'unknown' },
    { ...local(), sessionRef: 'borrowed' },
    { ...local(), imageRef: 'unknown' },
    { ...local(), agentRef: 'remote' },
    { ...local(), agentRef: 'missing' },
    { ...local(), text: '  ' },
    { ...local(), requestId: '../agent' },
    { ...local(), command: 'anything' },
    { ...remote(), workspaceRef: undefined },
    { ...remote(), history: [] },
    { ...remote(), imageRef: 'file' },
    { ...remote(), agentRef: 'codex' },
    { ...remote(), sessionRef: 'x' },
    { ...remote(), continuationRef: 'x' },
    { ...remote(), token: 'key' },
    { ...remote(), url: 'https://example.com' },
    { ...remote(), grantRevision: 3 },
  ]) {
    await assert.rejects(service.run(ctx, invalid))
  }
  await assert.rejects(service.run({ ...ctx, owner: true }, local()))
  await assert.rejects(service.run({ ...ctx, grantRevision: 2 }, local()))
  assert.equal(claims.length, 0)
  assert.equal(runs.length, 0)
})
test('群、公开看板、A2A 入站隔离；保留结构化意图和分析，不允许借只读入口转派', async (t) => {
  const { service, analysis, runs, grants, workspaces } = fixture(t)
  const purposes = {
    group: ['intent', 'groupRead'],
    board: ['boardDraft'],
    a2aInbound: ['incoming'],
    phone: [],
    local: [],
  }
  for (const [entry, accepted] of Object.entries(purposes)) {
    const ctx = actor(entry)
    if (['board', 'a2aInbound'].includes(entry)) {
      assert.deepEqual(await service.list(ctx), [])
      await assert.rejects(service.run(ctx, local()))
      await assert.rejects(service.run(ctx, remote()))
    }
    for (const purpose of ['intent', 'groupRead', 'boardDraft', 'incoming']) {
      const req = { requestId: purpose, text: '只读', purpose }
      if (!accepted.includes(purpose)) {
        await assert.rejects(service.analyze(ctx, req))
        continue
      }
      const events = await collect(service, ctx, service.analyze(ctx, req))
      const last = events.at(-1)
      assert.equal(last.kind, 'analysis')
      assert.equal(
        purpose === 'intent' ? last.result.intent : last.result.outcome,
        purpose === 'intent' ? 'task' : 'completed'
      )
    }
  }
  const base = { purpose: 'boardDraft', text: '测试', requestId: 'invalid' }
  for (const args of [
    { snippets: [] },
    { imageRef: 'image' },
    { sessionRef: 'session' },
    { history: [] },
    { projectMode: true },
    { agentRef: 'remote' },
  ]) {
    await assert.rejects(service.analyze(actor('board'), { ...base, ...args }))
  }
  await assert.rejects(
    service.analyze(actor('a2aInbound'), { ...base, purpose: 'incoming', imageRef: 'test' })
  )
  grants.at(-1).agent.kind = 'a2a'
  await assert.rejects(service.analyze(actor('board'), base))
  assert.equal(analysis.length, 4)
  assert.equal(runs.length, 0)
  assert.deepEqual(workspaces.holders(), [])
})
test('远程仅发逐次批准的文字，群成员无法代批或读取外发审批正文', async (t) => {
  const { service, prompts, runs } = fixture(t)
  const ctx = actor()
  const req = remote()
  const run = await service.run(ctx, req)
  req.text = '批准后尝试替换内容'
  const { request } = await until(() => prompts[0])
  assert.equal(request.action, 'outboundText')
  assert.equal(request.text, remote().text)
  assert.equal(runs.length, 0)
  for (const other of [ctx, actor('phone'), actor('a2aInbound'), actor('local', 'other')]) {
    await assert.rejects(service.decide(other, run.runId, request.approvalId, 'allowOnce'))
  }
  await assert.rejects(service.decide(admin, run.runId, 'fake', 'allowOnce'))
  await service.decide(admin, run.runId, request.approvalId, 'allowOnce')
  await assert.rejects(service.decide(admin, run.runId, request.approvalId, 'allowOnce'))
  const events = await collect(service, ctx, run)
  assert.equal(events.at(-1).text, '已收到')
  assert.ok(!JSON.stringify(events).includes(request.text))
  assert.ok(!JSON.stringify(events).includes(request.destination))
  assert.equal(runs.length, 1)
  assert.equal(runs[0].text, remote().text)
  for (const key of [
    'ctx',
    'workspace',
    'history',
    'device',
    'sessionRef',
    'imageRef',
    'principal',
    'req',
  ]) {
    assert.equal(key in runs[0], false)
  }
})
test('配对设备只能确认自己任务，拒绝、过期、凭据修订变化均零发送', async (t) => {
  const { service, runs, grants } = fixture(t, { approvalMs: 100 })
  const ctx = actor('phone')
  for (const mode of ['deny', 'expired', 'changed']) {
    const run = await service.run(ctx, remote(mode))
    for await (const event of service.events(ctx, run.runId, 0)) {
      if (event.kind === 'approval') {
        const decide = (who, choice) => service.decide(who, run.runId, event.approvalId, choice)
        await assert.rejects(decide(actor('phone', 'other'), 'allowOnce'))
        await assert.rejects(decide(admin, 'allowOnce'))
        if (mode === 'deny') {
          await decide(ctx, 'deny')
        } else if (mode === 'changed') {
          grants.at(-2).identity = 'changed'
          await assert.rejects(decide(ctx, 'allowOnce'))
          service.revoke((c) => c.entry === 'phone')
          break
        }
      }
    }
    if (mode !== 'changed') {
      assert.equal((await service.read(ctx, run.runId)).state, 'rejected')
    }
  }
  assert.equal(runs.length, 0)
})
