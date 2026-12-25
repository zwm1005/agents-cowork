import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { until } from './agent-fixture.mjs'

// 只模拟项目 CLI 的 stdio 回执。审批、读写和绑定由真实适配器、服务和手机宿主完成。
// 临时线程依赖工作区和设备专属的 sessions 目录，续聊不能凭手机给出的任意编号恢复。
function projectCli() {
  const { readFileSync, writeFileSync } = require('node:fs')
  const { randomUUID } = require('node:crypto')
  const { join } = require('node:path')
  const cwd = process.cwd()
  const turnId = randomUUID()
  let threadId
  let session
  let previous
  const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n')
  const call = (id, tool, args) =>
    send({
      method: 'item/tool/call',
      id,
      params: { threadId, turnId, callId: randomUUID(), tool, arguments: args },
    })
  function finish(summary) {
    writeFileSync(session, JSON.stringify({ id: turnId, status: 'completed' }))
    const item = { type: 'agentMessage', text: JSON.stringify({ outcome: 'completed', summary }) }
    send({ method: 'item/completed', params: { threadId, turnId, item } })
    send({
      method: 'turn/completed',
      params: { threadId, turn: { id: turnId, status: 'completed' } },
    })
  }
  require('node:readline')
    .createInterface({ input: process.stdin })
    .on('line', (raw) => {
      const { method, id, params, result } = JSON.parse(raw)
      if (method === 'initialize') {
        send({ id, result: {} })
      } else if (method === 'thread/start' || method === 'thread/resume') {
        threadId = params.threadId ?? randomUUID()
        session = join(process.env.CODEX_HOME, 'sessions', threadId)
        previous = method === 'thread/resume' && JSON.parse(readFileSync(session, 'utf8'))
        send({
          id,
          result: {
            thread: { id: threadId, cwd, ephemeral: false, turns: previous ? [previous] : [] },
            cwd,
            sandbox: { type: 'readOnly', networkAccess: false },
            approvalPolicy: 'never',
            runtimeWorkspaceRoots: [],
            instructionSources: [],
          },
        })
      } else if (method === 'turn/start') {
        send({ id, result: { turn: { id: turnId } } })
        const question = params.input[0].text
        if (question === '生成报告') {
          call(10, 'cowork_read_file', { path: 'input.txt' })
        } else if (question === '继续' && previous) {
          finish('已恢复项目会话')
        } else {
          call(11, 'cowork_write_file', { path: 'report.txt', content: question })
        }
      } else if (result?.success && id === 10) {
        call(11, 'cowork_write_file', { path: 'report.txt', content: result.contentItems[0].text })
      } else if (result?.success && id === 11) {
        finish('已写入报告')
      }
    })
}

export async function phoneProject(
  t,
  { phoneHost, bindDevice, create, createCodexProgramAdapter, list }
) {
  const { admin, launch } = await phoneHost(t)
  const bindings = []
  const states = []
  const { dir, root, phones, grant, claims, prompts } = create(t, {
    approvalMs: 10000,
    stopMs: 2000,
    drivers: {
      async codex(input) {
        const result = await adapter.run(input)
        states.push(result.state)
        return result
      },
    },
    validateRefs: async (ctx, req, access) => !!phones.session(ctx, req, access),
  })
  const home = join(dir, 'codex')
  const cli = join(dir, 'codex.cjs')
  mkdirSync(home)
  writeFileSync(join(home, 'auth.json'), '{}')
  writeFileSync(cli, '#!' + process.execPath + '\n(' + projectCli.toString() + ')()\n', {
    mode: 0o700,
  })
  const adapter = createCodexProgramAdapter({
    agentRef: 'codex',
    project: true,
    home,
    locate: async () => cli,
    network: async () => ({}),
    session: async ({ ctx, req, access }) => phones.session(ctx, req, access),
    completed: async ({ ctx, req, access }, target) => {
      phones.completed(ctx, req, access, target)
      bindings.push(target)
    },
  })
  const file = join(root, 'report.txt')
  const value = '仅批准一次的项目内容'
  writeFileSync(join(root, 'input.txt'), value)
  const managed = launch('desktop')
  phones.attach(managed.child)
  async function pair() {
    const send = await managed.connect()
    const device = await bindDevice(admin, send)
    const request = (args = {}) => send('agents', { ...list, ...args })
    const { targetId } = await grant('codex', 'execute', device)
    const { epoch } = await request()
    return { request, device, epoch, targetId }
  }
  const { device, request, epoch, targetId } = await pair()
  const second = await pair()
  assert.notEqual(second.device.id, device.id)
  assert.equal(second.targetId, targetId)
  const start = (text, resumeTicket) => ({
    action: 'start',
    epoch,
    targetId,
    text,
    ticket: randomUUID(),
    resumeTicket,
  })
  const decide = (ticket, approvalId, allow = true) => ({
    action: 'decide',
    ticket,
    epoch,
    approvalId,
    allow,
  })
  const job = (ticket, state, prior) =>
    until(async () => {
      const { job } = await request()
      if (
        job?.ticket === ticket &&
        job.state === state &&
        (!prior || (job.approval && job.approval.approvalId !== prior))
      ) {
        return job
      }
    })
  const first = start('生成报告')
  assert.equal((await request(first)).error, undefined)
  const read = (await job(first.ticket, 'approval')).approval
  assert.equal(read.action, 'tool')
  assert.match(read.summary, /input\.txt/)
  assert.ok(!read.summary.includes(value))
  const readOnce = decide(first.ticket, read.approvalId)
  assert.equal((await request(readOnce)).error, undefined)
  const write = (await job(first.ticket, 'approval', read.approvalId)).approval
  assert.match(write.summary, /report\.txt/)
  assert.ok(write.summary.includes(value))
  assert.equal(existsSync(file), false)
  assert.equal((await request(readOnce)).error, 'expired')
  const writeOnce = decide(first.ticket, write.approvalId)
  assert.equal((await second.request({ ...writeOnce, epoch: second.epoch })).error, 'expired')
  assert.equal((await second.request()).job, undefined)
  assert.equal(existsSync(file), false)
  assert.equal((await request(writeOnce)).error, undefined)
  const created = await job(first.ticket, 'completed')
  assert.equal(created.text, '已写入报告')
  assert.equal(created.canResume, true)
  assert.equal(readFileSync(file, 'utf8'), value)
  assert.equal((await request(writeOnce)).error, 'expired')
  assert.equal((await request(first)).job.state, 'completed')
  assert.equal(claims.length, 1)

  const next = start('继续', first.ticket)
  assert.equal((await second.request({ ...next, epoch: second.epoch })).error, 'expired')
  const view = { action: 'view', targetId, epoch: second.epoch }
  assert.equal((await second.request(view)).last, undefined)
  assert.equal((await request(next)).error, undefined)
  const continued = await job(next.ticket, 'completed')
  assert.equal(continued.text, '已恢复项目会话')
  assert.equal(continued.canResume, true)
  assert.equal(bindings.length, 2)
  assert.equal(bindings[0].threadId, bindings[1].threadId)
  assert.notEqual(bindings[0].turnId, bindings[1].turnId)
  for (const handle of bindings.flatMap((target) => Object.values(target))) {
    assert.ok(!JSON.stringify([created, continued]).includes(handle))
  }
  assert.equal((await request(start('继续', first.ticket))).error, 'expired')
  const denied = start('拒绝覆盖', next.ticket)
  assert.equal((await request(denied)).error, undefined)
  const prompt = (await job(denied.ticket, 'approval')).approval
  assert.match(prompt.summary, /拒绝覆盖/)
  assert.equal((await request(decide(denied.ticket, prompt.approvalId, false))).error, undefined)
  await job(denied.ticket, 'rejected')
  assert.equal((await request(decide(denied.ticket, prompt.approvalId))).error, 'expired')
  assert.equal(readFileSync(file, 'utf8'), value)

  const revoked = start('撤权前待批准')
  assert.equal((await request(revoked)).error, undefined)
  const pending = (await job(revoked.ticket, 'approval')).approval
  await grant('codex', null, device)
  const stale = decide(revoked.ticket, pending.approvalId)
  assert.equal((await request(stale)).error, 'expired')
  await grant('codex', 'execute', device)
  const fresh = await request()
  assert.notEqual(fresh.epoch, epoch)
  assert.equal(fresh.job, undefined)
  assert.equal((await request({ ...stale, epoch: fresh.epoch })).error, 'expired')
  assert.equal(
    (await request({ ...start('继续', next.ticket), epoch: fresh.epoch })).error,
    'expired'
  )
  assert.equal((await request({ ...view, epoch: fresh.epoch })).last, undefined)
  assert.equal((await second.request()).epoch, second.epoch)
  // 等待子进程收尾后再核对磁盘，防止仅因手机页面已清空而误判撤权成功。
  await until(() => states.length === 4)
  assert.deepEqual(states, ['completed', 'completed', 'rejected', 'cancelled'])
  assert.equal(readFileSync(file, 'utf8'), value)
  assert.equal(bindings.length, 2)
  assert.equal(claims.length, 4)
  assert.deepEqual(prompts, [])
}
