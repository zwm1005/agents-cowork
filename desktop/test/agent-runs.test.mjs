import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  actor,
  admin,
  api,
  collect,
  fixture,
  local,
  remote,
  until,
  done,
} from './agent-fixture.mjs'

test('运行记录保留可操作的失败原因，未知错误和上游正文不进入事件或数据库', async (t) => {
  const secret = randomUUID()
  const { service, setup, file } = fixture(t)
  const ctx = actor()
  const cases = [
    ['401 unauthorized', 'LOGIN', '登录'],
    ['connection timeout', 'TIMEOUT', '超时'],
    ['dns error', 'NETWORK', '网络'],
    ['429', 'QUOTA', '使用限制'],
    ['model not found', 'MODEL', '模型'],
  ]
  for (const [message, cause, hint] of cases) {
    setup.isolated = async () => {
      throw api.responseError({ message, detail: secret })
    }
    const req = { purpose: 'intent', requestId: cause, text: '只读检查' }
    const events = await collect(service, ctx, service.analyze(ctx, req))
    const last = events.at(-1)
    assert.equal(last.state, 'failed')
    assert.equal(last.errorCode, 'CODEX_' + cause)
    assert.ok(api.runErrorHint(last.errorCode).includes(hint))
    assert.ok(!JSON.stringify(events).includes(secret))
  }
  for (const error of [new Error(secret), new api.AnalysisError(secret)]) {
    setup.isolated = async () => {
      throw error
    }
    const req = { purpose: 'intent', requestId: error.constructor.name, text: '只读检查' }
    const result = await collect(service, ctx, service.analyze(ctx, req))
    assert.equal(result.at(-1).errorCode, 'ANALYSIS')
  }
  assert.equal(api.runErrorHint('CODEX_' + secret), undefined)
  assert.equal(readFileSync(file).includes(Buffer.from(secret)), false)
})

test('并发重试与新连接只预约一次，摘要冲突拒绝，落库没有正文和目录', async (t) => {
  const { service, runs, claims, file, setup, root } = fixture(t)
  const ctx = actor()
  const req = { ...local(), text: '本机问题_不保存_1923' }
  const other = new DatabaseSync(file)
  t.after(() => other.close())
  const again = new api.UnifiedAgentService({ ...setup, journal: new api.RunJournal(other) })
  const jobs = await Promise.all(
    Array.from({ length: 16 }, (_, i) => (i % 2 ? service : again).run(ctx, req))
  )
  assert.equal(new Set(jobs.map((j) => j.runId)).size, 1)
  const id = jobs[0].runId
  await until(async () => (await service.read(ctx, id)).state === 'completed')
  assert.equal((await again.run(ctx, req)).state, 'completed')
  assert.equal(runs.length, 1)
  assert.equal(claims.length, 1)
  await assert.rejects(again.run(ctx, { ...req, text: '替换文本' }), /原请求/)
  for (const otherCtx of [
    actor('phone'),
    actor('group', 'peer2'),
    actor('group', 'peer', 'room2'),
    { ...ctx, grantRevision: 9 },
  ]) {
    await assert.rejects(again.read(otherCtx, id))
    await assert.rejects(again.cancel(otherCtx, id))
    await assert.rejects(collect(again, otherCtx, jobs[0]))
  }
  const raw = readFileSync(file)
  for (const secret of [req.text, root, ctx.principal, req.workspaceRef]) {
    assert.equal(raw.includes(Buffer.from(secret)), false)
  }
})
test('启动意图后意外退出只标未知，重启不重发、不再预约', async (t) => {
  const { service, runs, journal, claims, grants } = fixture(t)
  const ctx = actor()
  const req = api.runRequest.parse(local())
  const { current } = journal.claim(ctx, req, api.digest(grants[0]))
  journal.advance(current, { ...current, seq: 2, state: 'starting' })
  assert.equal(journal.recoverInterrupted(), 1)
  assert.equal(journal.recoverInterrupted(), 0)
  assert.deepEqual(await service.run(ctx, req), {
    runId: current.runId,
    state: 'unknown',
    seq: 3,
    errorCode: 'INTERRUPTED',
  })
  assert.equal(runs.length, 0)
  assert.equal(claims.length, 0)
})
test('群内串行、跨群父子路径排队，手机已忙即拒绝，独立目录并行，排队撤权不启动', async (t) => {
  const begin = Promise.withResolvers()
  const started = []
  const { service, root, dir, grants, setup, workspaces } = fixture(t, {
    drivers: {
      codex: async (input) => {
        started.push(input.req.requestId)
        if (input.req.requestId === 'first') {
          await begin.promise
        }
        return done('ok')
      },
    },
  })
  const child = join(root, 'sub')
  const other = join(dir, 'another')
  mkdirSync(child)
  mkdirSync(other)
  let revoked = false
  setup.authorize = async (ctx) =>
    ctx.scopeId === 'second' && revoked
      ? []
      : [
          {
            ...grants[0],
            root: ctx.scopeId === 'other' ? other : ctx.scopeId === 'second' ? child : root,
          },
        ]
  const first = actor()
  const second = actor('group', 'b', 'second')
  const independent = actor('group', 'c', 'other')
  const a = await service.run(first, local('first'))
  await until(() => started.length === 1)
  const queued = await service.run(first, local('waiting'))
  const b = await service.run(second, local('child'))
  const busy = await collect(service, actor('phone'), service.run(actor('phone'), local('phone')))
  assert.equal(busy.at(-1).errorCode, 'WORKSPACE_BUSY')
  await collect(service, independent, service.run(independent, local('free')))
  assert.deepEqual(started, ['first', 'free'])
  assert.equal((await service.cancel(first, queued.runId)).state, 'cancelled')
  revoked = true
  begin.resolve()
  await collect(service, first, a)
  await until(() => workspaces.holders().length === 0)
  await delay(150)
  await assert.rejects(service.read(second, b.runId))
  assert.deepEqual(started, ['first', 'free'])
  assert.equal(workspaces.holders().length, 0)
})
test('审批不可串单，拒绝后不执行工具，群成员看不到命令和增量', async (t) => {
  let allowed = false
  const { service, prompts, workspaces } = fixture(t, {
    drivers: {
      codex: async ({ approve, emit }) => {
        emit('工具内部状态')
        allowed = await approve('申请写入文件 config.txt')
        return done(allowed ? '执行' : '未执行')
      },
    },
  })
  const ctx = actor()
  const job = await service.run(ctx, local())
  const { request } = await until(() => prompts[0])
  await assert.rejects(service.decide(admin, 'unknown', request.approvalId, 'allowOnce'))
  await assert.rejects(service.decide(ctx, job.runId, request.approvalId, 'allowOnce'))
  await service.decide(admin, job.runId, request.approvalId, 'deny')
  const events = await collect(service, ctx, job, 2)
  assert.equal(events.at(-1).text, '未执行')
  assert.equal(allowed, false)
  assert.ok(events.every((e) => e.seq > 2 && e.kind !== 'approval' && e.kind !== 'text'))
  assert.equal(workspaces.holders().length, 0)
})
test('手机流式响应按序续读，确认原生停止后才释放目录', async (t) => {
  const stop = Promise.withResolvers()
  const { service, workspaces } = fixture(t, {
    stopMs: 1500,
    drivers: {
      codex: async ({ signal, emit }) => {
        emit('第一段')
        emit('第二段')
        await stop.promise
        assert.equal(signal.aborted, true)
        return { state: 'cancelled' }
      },
    },
  })
  const ctx = actor('phone')
  const job = await service.run(ctx, local())
  await until(async () => (await service.read(ctx, job.runId)).seq === 5)
  assert.equal((await service.cancel(ctx, job.runId)).state, 'stopping')
  assert.equal(workspaces.holders().length, 1)
  stop.resolve()
  const events = await collect(service, ctx, job, 3)
  assert.deepEqual(
    events.filter((e) => e.kind === 'text').map((e) => e.delta),
    ['第一段', '第二段']
  )
  assert.equal(events.at(-1).state, 'cancelled')
  assert.equal(workspaces.holders().length, 0)
})
test('取消未确认时保留占用，迟到结果不覆盖未知态', async (t) => {
  const task = Promise.withResolvers()
  const { service, workspaces, root } = fixture(t, { drivers: { codex: () => task.promise } })
  const ctx = actor()
  const job = await service.run(ctx, local())
  await until(async () => (await service.read(ctx, job.runId)).state === 'running')
  await service.cancel(ctx, job.runId)
  const events = await collect(service, ctx, job)
  assert.equal(events.at(-1).state, 'unknown')
  assert.equal(workspaces.tryAcquire(root), undefined)
  await until(() => workspaces.holders()[0]?.state === 'quarantined')
  task.resolve(done('迟到数据'))
  await delay(5)
  assert.equal((await service.read(ctx, job.runId)).state, 'unknown')
  assert.equal(workspaces.tryAcquire(root), undefined)
})
test('外发断线只返回未知，重复请求不会二次发送或二次审批', async (t) => {
  let count = 0
  const { service, prompts } = fixture(t, {
    remote: async () => {
      count++
      throw Error('bearer never log')
    },
  })
  const ctx = actor()
  const run = await service.run(ctx, remote())
  const { request } = await until(() => prompts[0])
  await service.decide(admin, run.runId, request.approvalId, 'allowOnce')
  const events = await collect(service, ctx, run)
  assert.equal(events.at(-1).state, 'unknown')
  assert.equal((await service.run(ctx, remote())).state, 'unknown')
  assert.equal(count, 1)
  assert.equal(prompts.length, 1)
  assert.doesNotMatch(JSON.stringify(events), /bearer/)
})
test('撤销群成员时终止待审批和等待队列，先前的同意失效', async (t) => {
  const { service, prompts, runs } = fixture(t)
  const ctx = actor()
  const first = await service.run(ctx, remote())
  const second = await service.run(ctx, local())
  const { request } = await until(() => prompts[0])
  service.revoke((c) => c.scopeId === ctx.scopeId)
  await assert.rejects(service.decide(admin, first.runId, request.approvalId, 'allowOnce'))
  for (const job of [first, second]) {
    assert.equal((await service.read(ctx, job.runId)).state, 'cancelled')
  }
  assert.equal(runs.length, 0)
})

test('同群按接收顺序入队，沿用四项上限，重试不占名额，返回值不能修改内部快照', async (t) => {
  const ready = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const starts = []
  const { service, claims, setup, grants } = fixture(t, {
    drivers: {
      codex: async ({ req }) => {
        starts.push(req.requestId)
        await finish.promise
        return done('完成')
      },
    },
  })
  let first = true
  setup.authorize = async () => {
    if (first) {
      first = false
      await ready.promise
    }
    return grants
  }
  const ctx = actor()
  const requests = ['one', 'two', 'three', 'four'].map((id) => service.run(ctx, local(id)))
  await delay(10)
  assert.equal(claims.length, 0)
  ready.resolve()
  const jobs = await Promise.all(requests)
  const firstId = jobs[0].runId
  jobs[0].state = 'completed'
  jobs[0].runId = 'bad'
  await assert.rejects(service.run(ctx, local('five')), /队列已满/)
  assert.equal((await service.run(ctx, local('one'))).runId, firstId)
  assert.equal(claims.length, 4)
  finish.resolve()
  await service.drain()
  assert.deepEqual(starts, ['one', 'two', 'three', 'four'])
})
test('异步复核成员授权期间，电脑主人退出时禁止旧弹窗放行', async (t) => {
  let owner = true
  const { service, setup, grants, prompts, runs } = fixture(t, { isOwner: () => owner })
  const run = await service.run(actor(), remote())
  const { request } = await until(() => prompts[0])
  setup.authorize = async () => {
    owner = false
    return grants
  }
  await assert.rejects(service.decide(admin, run.runId, request.approvalId, 'allowOnce'))
  service.revoke(() => true)
  await service.drain()
  assert.equal(runs.length, 0)
})
test('最终状态无法写盘时保留占用，订阅、查询和重试都显示未知', async (t) => {
  const { service, runs, workspaces, db } = fixture(t)
  db.exec(
    "CREATE TRIGGER fail_state BEFORE UPDATE ON agent_runs_v1 WHEN NEW.state='completed' BEGIN SELECT RAISE(ABORT,'full'); END;"
  )
  const ctx = actor()
  const job = await service.run(ctx, local())
  const result = await collect(service, ctx, job)
  assert.equal(result.at(-1).errorCode, 'JOURNAL')
  assert.equal((await service.read(ctx, job.runId)).state, 'unknown')
  assert.equal((await service.run(ctx, local())).state, 'unknown')
  assert.equal(workspaces.holders()[0].state, 'quarantined')
  assert.equal(runs.length, 1)
})

test('同一条群消息先判意图再处理，预约一次且不允许换正文或实例', async (t) => {
  const { service, setup, claims, runs } = fixture(t)
  const ctx = actor()
  const req = local('intent-first')
  const intent = { purpose: 'intent', text: req.text, requestId: req.requestId }
  await collect(service, ctx, service.analyze(ctx, intent))
  await assert.rejects(service.run(ctx, { ...req, text: '冒用原编号' }))
  await assert.rejects(service.run(ctx, { ...req, agentRef: 'dsh' }))
  const events = await collect(service, ctx, service.run(ctx, req))
  assert.equal(events.at(-1).state, 'completed')
  assert.equal((await service.run(ctx, req)).state, 'completed')
  assert.equal(claims.length, 1)
  setup.isolated = async () => ({ intent: 'manual', question: '', chatReply: '' })
  await collect(service, ctx, service.analyze(ctx, { ...intent, requestId: 'manual' }))
  await assert.rejects(service.run(ctx, local('manual')))
  assert.equal(runs.length, 1)
})
test('撤权同时作废尚未完成探测、尚未入队的任务', async (t) => {
  const inspect = Promise.withResolvers()
  const { service, runs, claims, grants } = fixture(t, { authorize: () => inspect.promise })
  const pending = service.run(actor(), local())
  await delay(5)
  service.revoke(() => true)
  await service.drain()
  inspect.resolve(grants)
  await assert.rejects(pending)
  assert.equal(runs.length, 0)
  assert.equal(claims.length, 0)
})
