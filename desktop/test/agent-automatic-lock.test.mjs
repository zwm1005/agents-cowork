import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { build } from 'esbuild'

const out = await build({
  stdin: {
    contents:
      "export {Automatic} from './src/automatic'; export {createWorkspaceLock} from './src/agents/workspace-lock'",
    resolveDir: process.cwd(),
  },
  platform: 'node',
  format: 'esm',
  bundle: true,
  write: false,
})
const { Automatic, createWorkspaceLock } = await import(
  'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].contents).toString('base64')
)

const req = {
  room: 'e'.repeat(32),
  device: 'AC615FC2',
  project: 'demo',
  id: 'd'.repeat(32),
  text: '请核对 paybalance 的失败原因',
}
const task = { intent: 'task' }
const result = { outcome: 'completed', summary: '完成核对' }
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-old-group-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'root')
  const child = join(root, 'child')
  mkdirSync(child, { recursive: true })
  const db = join(dir, 'coordination')
  const lock = createWorkspaceLock(db)
  const peer = createWorkspaceLock(db)
  return { root, child, lock, peer }
}

function automatic(lock, { grant, work, dsh, review, accept }) {
  return new Automatic(
    async (mode, body, signal, local) => {
      if (mode === 'review') {
        return review?.(body) ?? task
      }
      return work?.(local, signal) ?? result
    },
    grant,
    accept ?? (() => {}),
    undefined,
    undefined,
    undefined,
    dsh,
    lock
  )
}

test('旧群 · Codex 与 DSH 的父子目录写入共用宿主锁，取得锁后才接单', async (t) => {
  const { root, child, lock, peer } = fixture(t)
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const waiting = Promise.withResolvers()
  const order = []
  const runner = automatic(
    {
      acquire(...args) {
        if (args[0] === child) {
          waiting.resolve()
        }
        return lock.acquire(...args)
      },
    },
    {
      grant: (q) =>
        q.room === req.room
          ? { root, local: true }
          : { root: child, local: true, dshFingerprint: 'project' },
      accept: (q) => order.push('accept:' + q.room[0]),
      work: async (local) => {
        order.push('codex')
        local.started('t')
        started.resolve()
        await finish.promise
        local.completed({ threadId: 't', turnId: '1' })
        return result
      },
      dsh: async () => {
        order.push('dsh')
        assert.equal(peer.tryAcquire(root), undefined)
        return '核对完成'
      },
    }
  )
  const codex = runner.enqueue(req)
  await started.promise
  assert.equal(peer.tryAcquire(child), undefined)
  const dsh = runner.enqueue({ ...req, room: 'f'.repeat(32) })
  await waiting.promise
  assert.deepEqual(order, ['accept:e', 'codex'])
  finish.resolve()
  assert.equal((await codex).kind, 'result')
  assert.equal((await dsh).kind, 'result')
  assert.deepEqual(order, ['accept:e', 'codex', 'dsh', 'accept:f'])
  assert.deepEqual(peer.holders(), [])
})

test('旧群 · 只读分析、本机意图识别与闲聊不占写锁', async (t) => {
  const { root, lock, peer } = fixture(t)
  const busy = peer.tryAcquire(root)
  const events = []
  const runner = automatic(
    {
      acquire() {
        events.push('locked')
        throw Error()
      },
    },
    {
      grant: (q) => ({ root, local: q.room === req.room }),
      review: (body) => {
        events.push('review')
        return body.projectMode ? { intent: 'chat', chatReply: '你好' } : task
      },
      work: (local) => {
        events.push(local ? 'local' : 'read')
        return result
      },
    }
  )
  assert.equal((await runner.enqueue(req)).outcome, 'chat')
  assert.equal((await runner.enqueue({ ...req, room: 'a'.repeat(32) })).kind, 'result')
  assert.deepEqual(events, ['review', 'review', 'read'])
  assert.equal(lock.holders().length, 1)
  busy.release()
})

test('旧群 · 等待期间撤销授权或 DSH 指纹改变，获得锁后复核失败则释放且不接单', async (t) => {
  const { root, lock, peer } = fixture(t)
  for (const dshFingerprint of [undefined, 'project']) {
    const busy = peer.tryAcquire(root)
    const waiting = Promise.withResolvers()
    let grant = { root, local: true, dshFingerprint }
    const calls = []
    const runner = automatic(
      {
        acquire(...args) {
          waiting.resolve()
          return lock.acquire(...args)
        },
      },
      {
        grant: () => grant,
        accept: () => calls.push('accepted'),
        work: () => calls.push('started'),
        dsh: () => calls.push('dsh'),
      }
    )
    const job = runner.enqueue(req)
    await waiting.promise
    grant = dshFingerprint ? { ...grant, dshFingerprint: 'other' } : { ...grant, local: false }
    busy.release()
    assert.equal((await job).kind, 'manual')
    assert.deepEqual(calls, [])
    assert.deepEqual(peer.holders(), [])
  }
})

test('旧群 · 等待锁期间取消不会影响已持锁的其他任务', async (t) => {
  const { root, lock, peer } = fixture(t)
  const busy = peer.tryAcquire(root)
  const waiting = Promise.withResolvers()
  let accepted = false
  const runner = automatic(
    {
      acquire(...args) {
        waiting.resolve()
        return lock.acquire(...args)
      },
    },
    {
      grant: () => ({ root, local: true }),
      accept: () => {
        accepted = true
      },
    }
  )
  const job = runner.enqueue(req)
  await waiting.promise
  assert.equal(runner.cancelTask(req.room, req.id), 1)
  assert.equal((await job).kind, 'manual')
  assert.equal(accepted, false)
  assert.equal(lock.holders()[0].id, busy.id)
  busy.release()
  assert.deepEqual(lock.holders(), [])
})

test('旧群 · 已投递取消后先隔离，挂起或迟到返回不能放开工作区', async (t) => {
  const { root, lock, peer } = fixture(t)
  for (const dshFingerprint of [undefined, 'project']) {
    const started = Promise.withResolvers()
    const finish = Promise.withResolvers()
    const runner = automatic(lock, {
      grant: () => ({ root, local: true, dshFingerprint }),
      work: async (local) => {
        local.started('thread')
        started.resolve()
        await finish.promise
        throw Error('中断')
      },
      dsh: async () => {
        started.resolve()
        await finish.promise
        return '迟到的结果'
      },
    })
    const job = runner.enqueue(req)
    await started.promise
    runner.cancelRoom(req.room)
    assert.equal(peer.holders()[0].state, 'quarantined')
    assert.equal(peer.tryAcquire(root), undefined)
    finish.resolve()
    assert.equal((await job).kind, 'manual')
    assert.equal(peer.tryAcquire(root), undefined)
    assert.equal(peer.confirmStopped(peer.holders()[0].id), true)
  }
})

test('旧群 · Codex 投递前失败可以释放，已投递却未完成或 DSH 异常则保留占用', async (t) => {
  const { root, lock, peer } = fixture(t)
  const grant = () => ({ root, local: true })
  await automatic(lock, {
    grant,
    work: () => {
      throw Error('未安装')
    },
  }).enqueue(req)
  assert.deepEqual(peer.holders(), [])
  const runs = [
    {
      grant,
      work: (local) => {
        local.started('t')
        throw Error('连接中断')
      },
    },
    {
      grant,
      work: (local) => {
        local.started('t')
        return result
      },
    },
    {
      grant: () => ({ ...grant(), dshFingerprint: 'project' }),
      dsh: () => {
        throw Error('未确认退出')
      },
    },
  ]
  for (const run of runs) {
    await automatic(lock, run).enqueue(req)
    assert.equal(peer.holders()[0].state, 'quarantined')
    assert.equal(peer.tryAcquire(root), undefined)
    assert.equal(peer.confirmStopped(peer.holders()[0].id), true)
  }
})

test('旧群 · 未传工作区锁时沿用原有调用方式', async (t) => {
  const { root } = fixture(t)
  const grant = () => ({ root, local: true })
  const job = automatic(undefined, {
    grant,
    work: (local) => {
      local.started('old')
      return result
    },
  })
  assert.equal((await job.enqueue(req)).threadId, 'old')
})
