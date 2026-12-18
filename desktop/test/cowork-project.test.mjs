import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { build } from 'esbuild'
import { binary, localModel } from './pwa-model.mjs'

const out = await build({
  stdin: {
    contents:
      "export {appRunner} from './src/app-runner';export {connectCodex,reference} from './src/mobile/catalog';export {History} from './src/history';export {Automatic} from './src/automatic'",
    resolveDir: process.cwd(),
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
})
const mod = { exports: {} }
new Function('module', 'exports', 'require', out.outputFiles[0].text)(
  mod,
  mod.exports,
  createRequire(import.meta.url)
)
const { appRunner, connectCodex, reference, History, Automatic } = mod.exports

function workspace(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-bind-')))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  const home = join(dir, 'home')
  const root = join(dir, 'project')
  mkdirSync(home)
  mkdirSync(root)
  return { home, root }
}

test(
  'CoWork 正式会话 · 本机 Codex 绑定工作区，手机列表和正文可读，续聊不重复创建',
  {
    skip: !existsSync(binary),
    timeout: 40000,
  },
  async (t) => {
    const { home, root } = workspace(t)
    const { projectId } = await localModel(t, home, root, undefined, [])
    const run = appRunner(home, async () => binary)
    const signal = AbortSignal.timeout(30000)
    let target
    const ids = []
    const local = {
      root,
      device: 'TEST1234',
      started: (id) => ids.push(id),
      completed: (value) => {
        target = value
      },
    }
    const stages = []
    await run('work', { message: '检查测试项目' }, signal, local, (phase) => stages.push(phase))
    assert(stages.includes('analyzing'))
    assert.equal(target.threadId, ids[0])
    await run('work', { message: '接着检查' }, signal, { ...local, resume: target })
    assert.deepEqual(ids, [ids[0], ids[0]])
    const rpc = await connectCodex(binary, home)
    try {
      const catalog = rpc.catalog
      const call = catalog.call
      // 仅模拟登录身份。工作区、会话归属、消息和手机过滤均使用实际实现。
      catalog.call = (method, params) =>
        method === 'account/read'
          ? {
              account: { type: 'chatgpt' },
              userId: 'test',
              workspaceRouting: { chatgptAccountId: 'test' },
            }
          : call(method, params)
      const { owner, projects } = await catalog.list()
      const scope = { owner, projects: [projects[0].fingerprint] }
      const { threads } = await catalog.snapshot(scope, 'test')
      assert.equal(threads.length, 1)
      assert.equal(threads[0].id, reference('test', projectId, ids[0]))
      assert.match(threads[0].title, /^Agents CoWork · 检查测试项目/)
      const page = await catalog.history(scope, 'test', threads[0].project, threads[0].id)
      assert.equal(page.turns.length, 2)
      assert.deepEqual(
        page.turns.map((turn) => turn.messages[0].text),
        ['检查测试项目', '接着检查']
      )
    } finally {
      rpc.close()
    }
  }
)

test(
  'CoWork 私信 · 第三次引用首轮时沿用最新授权轮次，本机另行追加后停止自动续接',
  { skip: !existsSync(binary), timeout: 45000 },
  async (t) => {
    const { home, root } = workspace(t)
    const { requests } = await localModel(t, home, root, undefined, [])
    const run = appRunner(home, async () => binary)
    const history = new History(':memory:', () => ({
      seal: (text) => Buffer.from(text),
      open: (data) => data.toString(),
    }))
    t.after(() => history.close())
    const grant = { root, local: true }
    const room = 'a'.repeat(32)
    const device = 'AB123456'
    const started = []
    const worker = new Automatic(
      async (mode, ...args) => (mode === 'review' ? { intent: 'task' } : run(mode, ...args)),
      () => grant,
      () => {},
      (_, thread) => started.push(thread),
      history.conversation.bind(history),
      history.remember.bind(history)
    )
    const ask = async (n, replyTo) => {
      const id = String(n).repeat(32)
      const text = '检查测试问题' + n
      const item = {
        type: 'task',
        project: 'demo',
        id,
        text,
        replyTo,
        at: Date.now(),
        peer: device,
        mine: false,
      }
      history.write(room, [item])
      const reply = await worker.enqueue({ room, device, project: item.project, id, text, replyTo })
      if (reply.kind === 'result') {
        history.write(room, [{ ...item, result: reply.text, threadId: reply.threadId }])
      }
      return reply
    }
    const first = '1'.repeat(32)
    const original = await ask(1)
    assert.ok(original.threadId)
    assert.equal((await ask(2, first)).kind, 'result')
    assert.equal((await ask(3, first)).kind, 'result')
    assert.deepEqual(started, Array(3).fill(original.threadId))
    assert.equal(requests.length, 3)
    const resume = history.binding(room, '3'.repeat(32)).resume
    await run('work', { message: '仅本机查看' }, AbortSignal.timeout(10000), {
      root,
      device,
      resume,
      started: () => {},
    })
    const blocked = await ask(4, first)
    assert.equal(blocked.kind, 'manual')
    assert.match(blocked.note, /已停止续接/)
    assert.equal(requests.length, 4)
    assert.equal(started.length, 3)
  }
)

function fixture() {
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')
  const cwd = process.cwd()
  const project = (id, path) => ({ id, roots: [{ path }] })
  require('node:readline')
    .createInterface({ input: process.stdin })
    .on('line', (line) => {
      const { id, method, params } = JSON.parse(line)
      if (method === 'initialize') {
        send({ id, result: {} })
      } else if (method === 'project/list') {
        const first = [
          project('nested', cwd + '/inner'),
          project('parent', require('node:path').dirname(cwd)),
        ]
        if (mode === 'ambiguous') {
          first.push(project('first', cwd))
        }
        const last =
          mode === 'missing' ? [] : [{ id: 'second', roots: [{ path: '/other' }, { path: cwd }] }]
        send({ id, result: params.cursor ? { data: last } : { data: first, nextCursor: 'more' } })
      } else if (method === 'thread/start') {
        const assigned = params.projectId ?? 'unassigned'
        send({
          id,
          result: {
            cwd,
            runtimeWorkspaceRoots: params.runtimeWorkspaceRoots,
            thread: {
              id: assigned,
              cwd,
              ephemeral: params.ephemeral,
              projectId: mode === 'mismatch' ? 'wrong' : assigned,
            },
          },
        })
      } else if (method === 'turn/start') {
        send({ id, result: { turn: { id: 'turn' } } })
        const state = { threadId: params.threadId, turnId: 'turn' }
        send({
          method: 'item/completed',
          params: { ...state, item: { type: 'agentMessage', text: 'done' } },
        })
        send({
          method: 'turn/completed',
          params: { ...state, turn: { id: 'turn', status: 'completed' } },
        })
      }
    })
}

test(
  'CoWork 工作区 · 跨页查找唯一根目录，拒绝错误回执，同名、嵌套和多重归属不猜测',
  {
    skip: process.platform === 'win32',
    timeout: 15000,
  },
  async (t) => {
    const { home, root } = workspace(t)
    for (const mode of ['unique', 'ambiguous', 'missing', 'mismatch']) {
      const cli = join(home, mode + '.cjs')
      writeFileSync(
        cli,
        '#!' +
          process.execPath +
          '\nconst mode=' +
          JSON.stringify(mode) +
          '\n' +
          fixture.toString() +
          '\nfixture()\n',
        { mode: 0o700 }
      )
      const run = appRunner(home, async () => cli)
      const ids = []
      const work = run('work', { message: 'projectId=first' }, AbortSignal.timeout(3500), {
        root,
        device: 'TEST1234',
        started: (id) => ids.push(id),
      })
      if (mode === 'mismatch') {
        await assert.rejects(work, /已授权目录/)
        assert.deepEqual(ids, [])
      } else {
        await work
        assert.deepEqual(ids, [mode === 'unique' ? 'second' : 'unassigned'])
      }
    }
  }
)
