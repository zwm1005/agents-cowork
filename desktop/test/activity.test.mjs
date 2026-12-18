import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const out = await build({
  stdin: {
    contents:
      "export { Activity, pulse,progressInfo } from './src/tasks/activity';export {frame} from './src/protocol';export {Automatic} from './src/automatic';export {activityLabel} from '../backend/web/work.js'",
    resolveDir: process.cwd(),
  },
  platform: 'node',
  format: 'esm',
  bundle: true,
  write: false,
})
const { Activity, pulse, progressInfo, frame, Automatic, activityLabel } = await import(
  'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].contents).toString('base64')
)
const req = {
  room: 'e'.repeat(32),
  id: 'd'.repeat(32),
  device: '00000001',
  project: 'demo',
  text: '请核查退款异常',
}

test('任务进度 · 执行 20 分钟，心跳不重置真实动作，密集事件合并，审批和结束立即上报', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 2000 })
  const events = []
  const activity = new Activity((data) => events.push(data))
  activity.update('starting')
  activity.update('command')
  for (let i = 0; i < 30; i++) {
    t.mock.timers.tick(50)
    activity.update('command')
  }
  assert.equal(events.length, 2)
  for (let i = 0; i < 80; i++) {
    t.mock.timers.tick(15000)
  }
  assert.equal(events.length, 82)
  assert.deepEqual(events.at(-1), { phase: 'command', elapsed: 1201, idle: 1200 })
  assert.match(
    activityLabel({ ...events.at(-1), updated: Date.now() }),
    /执行端在线，20 分 0 秒无新动作/
  )
  activity.update('approval')
  activity.update('editing')
  assert.deepEqual(
    events.slice(-2).map((x) => x.phase),
    ['approval', 'editing']
  )
  activity.finish('replied')
  activity.update('command')
  activity.finish('failed')
  t.mock.timers.tick(60000)
  assert.equal(events.length, 85)
  assert.equal(events.at(-1).phase, 'replied')
})
test('任务进度 · 只发固定阶段与秒数，断联时保留最后状态，已结束不再计时', () => {
  const data = { phase: 'tool', elapsed: 11, idle: 2 }
  assert(
    frame.safeParse({ id: req.id, project: req.project, type: 'activity', progress: data }).success
  )
  for (const extra of [
    { phase: 'echo' },
    { idle: -1 },
    { idle: 12 },
    { elapsed: 1.5 },
    { elapsed: 86401 },
    { text: 'private' },
  ]) {
    assert(!pulse.safeParse({ ...data, ...extra }).success)
  }
  const info = { ...data, updated: 100000 }
  assert.match(activityLabel(info, 144999), /44 秒前上报/)
  assert.match(activityLabel(info, 145000), /进度暂未更新/)
  assert.match(activityLabel({ ...info, phase: 'draft' }, 450000), /用时 11 秒/)
  assert(progressInfo({ ...data, receivedAt: Date.now() - 45000 }).stale)
})
test('任务进度 · 同时执行两群，取消其中一群即停报，另一群仍能回传', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 30000 })
  const releases = []
  const runner = new Automatic(
    async (mode, payload, signal, local, stage) => {
      if (mode === 'review') {
        return { intent: 'task' }
      }
      stage('command')
      await new Promise((resolve) => {
        releases.push(resolve)
        signal.addEventListener('abort', resolve, { once: true })
      })
      return { outcome: 'completed', summary: '已核对' }
    },
    () => ({ root: '/tmp', local: true }),
    () => {}
  )
  const a = [],
    b = []
  const first = runner.enqueue(req, undefined, (p) => a.push(p))
  const second = runner.enqueue({ ...req, room: 'a'.repeat(32) }, undefined, (p) => b.push(p))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(releases.length, 2)
  t.mock.timers.tick(1500)
  assert.equal(a.at(-1).phase, 'command')
  runner.cancelRoom(req.room)
  await first
  const count = a.length
  assert.equal(a.at(-1).phase, 'stopped')
  t.mock.timers.tick(15000)
  assert.equal(a.length, count)
  assert.equal(b.at(-1).elapsed, 16)
  releases[1]()
  assert.equal((await second).kind, 'result')
  assert.equal(b.at(-1).phase, 'replied')
})
test('自动处理 · 闲聊不发进度，心跳链路异常不阻止回传结果', async () => {
  for (const intent of ['chat', 'task']) {
    let emissions = 0
    const runner = new Automatic(
      async (mode) =>
        mode === 'review'
          ? { intent, chatReply: intent === 'chat' ? '你好呀！' : '' }
          : { outcome: 'completed', summary: '已完成' },
      () => ({ root: '/tmp', local: true }),
      () => {}
    )
    const result = await runner.enqueue(req, undefined, () => {
      emissions++
      throw Error('offline')
    })
    assert.equal(result.kind, 'result')
    assert.equal(result.outcome === 'chat', intent === 'chat')
    assert.equal(emissions, intent === 'chat' ? 0 : 2)
  }
})
