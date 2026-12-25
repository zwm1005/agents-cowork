import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID, createCipheriv, createDecipheriv } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, realpathSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { buildSync } from 'esbuild'
import { setImmediate } from 'node:timers/promises'

const bundle = buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: ['service', 'store', 'wire', 'analysis']
      .map((m) => "export * from './src/forum/" + m + "'")
      .join('\n'),
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
})
const loaded = { exports: {} }
new Function('module', 'require', bundle.outputFiles[0].text)(
  loaded,
  createRequire(import.meta.url)
)
const { Forum, ForumStore, forumPacket, forumReader } = loaded.exports
const me = 'AAAABBBB',
  peer = 'CCCCDDDD',
  other = 'EEEEFFFF'
const room = 'a'.repeat(32)
const recipients = (agents) => agents.map(({ device, ref, name }) => ({ device, ref, name }))
function network(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'acw-forum-')))
  const secret = randomBytes(32)
  const cipher = () => ({
    seal(value) {
      const nonce = randomBytes(12)
      const engine = createCipheriv('aes-256-gcm', secret, nonce)
      return Buffer.concat([nonce, engine.update(value), engine.final(), engine.getAuthTag()])
    },
    open(value) {
      const engine = createDecipheriv('aes-256-gcm', secret, value.subarray(0, 12))
      engine.setAuthTag(value.subarray(-16))
      return Buffer.concat([engine.update(value.subarray(12, -16)), engine.final()]).toString()
    },
  })
  const hosts = {},
    contexts = {},
    requests = [],
    traffic = []
  const path = (id) => join(root, id + '.sqlite')
  let runner = async ({ instruction }) => '结论 ' + instruction
  function start(id) {
    hosts[id]?.close()
    const context = (contexts[id] ??= {
      id: room,
      self: id,
      members: [me, peer, other],
      revision: 7,
      available: true,
      read: true,
      root,
    })
    hosts[id] = new Forum({
      store: new ForumStore(path(id), cipher),
      room(r) {
        assert.equal(r, room)
        return context
      },
      async choose(_, name) {
        const folder = join(root, name)
        mkdirSync(folder, { recursive: true })
        return folder
      },
      async run(job) {
        requests.push({ id, job })
        return runner(job)
      },
      notify() {},
      send(_, to, data) {
        traffic.push({ from: id, to, data: forumPacket.parse(data) })
      },
    })
  }
  for (const id of [me, peer, other]) {
    start(id)
  }
  t.after(() => {
    for (const host of Object.values(hosts)) {
      host.close()
    }
    rmSync(root, { force: true, recursive: true })
  })
  async function call(id, cmd = {}) {
    const result = await hosts[id].call({ room, op: 'view', ...cmd })
    assert.equal(result.error, undefined)
    return result.view
  }
  async function deliver({ from, to, data }) {
    return call(to, { op: 'receive', peer: from, data })
  }
  async function drain() {
    await setImmediate()
    while (traffic.length) {
      await deliver(traffic.shift())
      await setImmediate()
    }
  }
  async function online(...devices) {
    for (const id of devices) {
      await call(id, { op: 'sync', peers: devices.filter((x) => x !== id) })
    }
    await drain()
  }
  return {
    start,
    call,
    traffic,
    requests,
    online,
    drain,
    deliver,
    hosts,
    contexts,
    path,
    root,
    setRunner(fn) {
      runner = fn
    },
  }
}
test('公开问答 · 本机和同事的三个 Agent 中只执行两个指定项目，目录隔离，公开历史持久化且重复投递不会重跑', async (t) => {
  const n = network(t)
  for (const [id, name] of [
    [peer, '前端'],
    [peer, '后端'],
    [me, '测试'],
  ]) {
    await n.call(id, { op: 'add', choose: true, name, about: '分析数据' })
  }
  await n.online(me, peer, other)
  const choices = (await n.call(me)).agents
  assert.equal(choices.length, 3)
  assert.ok(choices.filter((a) => a.device === peer).every((a) => !a.folder))
  const to = recipients(choices.filter((a) => a.name !== '后端'))
  await n.call(me, { op: 'ask', text: '请分析设计草稿', to })
  const question = n.traffic.find((e) => e.to === peer && e.data.kind === 'question')
  assert.ok(!JSON.stringify(question).includes(n.root))
  await n.drain()
  for (const id of [me, peer, other]) {
    const { posts, pending } = await n.call(id)
    assert.equal(posts.length, 3)
    assert.equal(pending, 0)
    assert.equal(posts.filter((p) => p.kind === 'answer').length, 2)
  }
  n.start(peer)
  await n.deliver(question)
  await n.drain()
  assert.deepEqual(
    n.requests.map((x) => x.job.root).sort(),
    ['前端', '测试'].map((name) => join(n.root, name)).sort()
  )
  assert.equal(n.requests.filter((x) => x.id === other).length, 0)
  assert.ok(!readFileSync(n.path(peer)).includes('请分析设计草稿'))
  assert.equal((await n.call(peer)).posts.length, 3)
})
test('离线补收 · 旁观者重连前双方重启，先收到答复等待原问题，确认后清空待投递记录', async (t) => {
  const n = network(t)
  await n.call(peer, { op: 'add', choose: false, name: '分析' })
  await n.online(me, peer)
  await n.call(me, { op: 'ask', text: '结果怎么样', to: recipients((await n.call(me)).agents) })
  await n.drain()
  assert.equal((await n.call(me)).pending, 1)
  assert.equal((await n.call(peer)).pending, 1)
  n.start(me)
  n.start(peer)
  await n.online(peer, other)
  assert.equal((await n.call(other)).posts.length, 0)
  await n.online(me, peer, other)
  await n.online(me, peer, other)
  assert.equal((await n.call(other)).posts.length, 2)
  assert.equal((await n.call(me)).pending + (await n.call(peer)).pending, 0)
  assert.equal(n.requests.length, 1)
  n.hosts[other].forget(room)
  assert.equal((await n.call(other)).posts.length, 0)
})
test('离线补收 · 等待原提问的答复不能堵住后面的消息，空闲轮询不传输历史', async (t) => {
  const n = network(t)
  await n.call(peer, { op: 'add', choose: false, name: '项目' })
  await n.online(me, peer)
  const to = recipients((await n.call(me)).agents)
  for (let i = 0; i < 5; i++) {
    await n.call(me, { op: 'ask', text: '第' + i + '条', to })
    await n.drain()
  }
  await n.call(peer, { op: 'ask', text: '独立的提问', to })
  await n.drain()
  await n.online(peer, other)
  assert.equal((await n.call(other)).posts.length, 0)
  const poll = await n.call(peer, { op: 'sync', peers: [other], poll: true })
  assert.equal(poll, undefined)
  assert.ok(n.traffic.every((e) => e.data.kind !== 'directory'))
  await n.drain()
  assert.equal((await n.call(other)).posts[0].text, '独立的提问')
  await n.online(me, peer, other)
  await n.online(me, peer, other)
  assert.equal((await n.call(other)).posts.length, 12)
  assert.equal((await n.call(peer)).pending, 0)
  assert.equal(n.requests.length, 6)
})
test('权限 · 已暂停的群不提问，旧目标、第三人冒名、带路径的消息和越权回复不执行', async (t) => {
  const n = network(t)
  await n.call(peer, { op: 'add', choose: true, name: '查询' })
  await n.online(me, peer, other)
  const to = recipients((await n.call(me)).agents)
  n.contexts[me].read = false
  const cmd = { op: 'ask', room, text: '查看项目文件', to }
  assert.ok((await n.hosts[me].call(cmd)).error)
  n.contexts[me].read = true
  await n.call(me, cmd)
  const data = n.traffic.find((e) => e.data.kind === 'question').data
  assert.equal(forumPacket.safeParse({ ...data, root: '/tmp' }).success, false)
  assert.ok((await n.hosts[peer].call({ room, op: 'receive', peer: other, data })).error)
  const forged = {
    kind: 'answer',
    id: randomUUID(),
    sender: me,
    question: data.id,
    by: other,
    at: Date.now(),
    ref: to[0].ref,
    text: '伪造回复',
  }
  assert.ok((await n.hosts[me].call({ room, op: 'receive', peer: other, data: forged })).error)
  await n.call(peer, { op: 'toggle', ref: to[0].ref })
  await n.drain()
  assert.equal(n.requests.length, 0)
  assert.ok((await n.hosts[me].call(cmd)).error)
  assert.equal(
    (await n.call(me)).posts.some((p) => p.text === '伪造回复'),
    false
  )
})
test('授权变化 · 使用本群 MCP，撤权中止在途处理，迟到答复不能发给任何人', async (t) => {
  const n = network(t)
  const mcp = { server: 'test', tools: [] }
  n.contexts[peer].mcp = mcp
  let release
  n.setRunner(
    () =>
      new Promise((resolve) => {
        release = resolve
      })
  )
  await n.call(peer, { op: 'add', choose: true, name: '核对' })
  await n.online(me, peer)
  const to = recipients((await n.call(me)).agents)
  await n.call(me, { op: 'ask', to, text: '核对昨天的记录' })
  await n.drain()
  assert.deepEqual(n.requests[0].job.mcp, mcp)
  await n.call(peer, { op: 'remove', ref: to[0].ref })
  assert.ok(n.requests[0].job.signal.aborted)
  release('不应发送')
  await n.drain()
  assert.equal((await n.call(me)).posts.length, 1)
})
test('权限 · 更换内置助手后不会沿用上一次选择，也不执行旧问题', async (t) => {
  const n = network(t)
  n.contexts[peer].readerRevision = 2
  await n.call(peer, { op: 'add', choose: true, name: '项目' })
  await n.online(peer, me)
  const before = recipients((await n.call(me)).agents)
  await n.call(me, { op: 'ask', text: '分析设计稿', to: before })
  n.contexts[peer].readerRevision = 3
  await n.drain()
  assert.equal(n.requests.length, 0)
  await n.online(peer, me)
  const after = recipients((await n.call(me)).agents)
  assert.notEqual(before[0].ref, after[0].ref)
  await n.call(me, { op: 'ask', text: '重新提问', to: after })
  await n.drain()
  assert.equal(n.requests.length, 1)
})
test('只读模型输入 · 不携带私信上下文或目录，按需读取当前目录的片段，拒绝未认证实例', async (t) => {
  const { root } = network(t)
  writeFileSync(join(root, 'invoice.ts'), 'const invoice = 120')
  const calls = []
  const run = forumReader(
    async (...args) => {
      calls.push(args)
      return { outcome: 'completed', summary: '正常' }
    },
    root,
    async () => true
  )
  const task = {
    root,
    signal: new AbortController().signal,
    validate() {},
    instruction: '总结下面的文本 invoice',
  }
  await run(task)
  await run({ ...task, instruction: '请结合项目分析 invoice 模块' })
  assert.deepEqual(calls[0][1].snippets, [])
  assert.ok(calls[1][1].snippets.join('').includes('invoice'))
  assert.ok(
    calls.every(
      (a) =>
        a[0] === 'work' &&
        a[3] === undefined &&
        !a[1].history &&
        !JSON.stringify(a[1]).includes(root)
    )
  )
  await assert.rejects(
    forumReader(
      async () => assert.fail(),
      root,
      async () => false
    )(task)
  )
})

test('公开进度 · 同步掉线或失去心跳时清除远端计时，允许补收答复', async (t) => {
  const n = network(t)
  await n.call(peer, { op: 'add', choose: true, name: '文档', about: '项目分析' })
  await n.online(me, peer)
  let finish
  n.setRunner(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  await n.call(me, { op: 'ask', text: '说明用途', to: recipients((await n.call(me)).agents) })
  await n.drain()
  assert.equal((await n.call(me)).clocks.length, 1)
  const now = Date.now
  try {
    Date.now = () => now() + 36000
    assert.equal((await n.call(me)).clocks.length, 0)
  } finally {
    Date.now = now
  }
  n.requests[0].job.phase('analyzing')
  await n.drain()
  assert.equal((await n.call(me)).clocks.length, 1)
  assert.equal((await n.call(me, { op: 'sync', peers: [] })).clocks.length, 0)
  finish('稍晚完成')
  await n.online(me, peer)
  assert.ok((await n.call(me)).posts.some((p) => p.text === '稍晚完成'))
})
test('最近窗口前移后，已加载的 510 条记录和新问答不重不漏', () => {
  const rows = Array.from({ length: 512 }, (_, i) => ({ by: me, id: String(i) }))
  const { mergePosts } = loaded.exports
  const cache = mergePosts(rows.slice(0, 10), rows.slice(10, 510))
  assert.deepEqual(mergePosts(cache, rows.slice(12)), rows)
})

test('执行端移除 Agent 后立即停止本机计时，不在撤权后公开答复', async (t) => {
  const n = network(t)
  await n.call(peer, {op:'add',choose:true,name:'资料',about:'查阅资料'})
  await n.online(me,peer)
  n.setRunner(() => new Promise(() => {}))
  const to = recipients((await n.call(me)).agents)
  await n.call(me,{op:'ask',text:'查看资料',to})
  await n.drain()
  assert.equal((await n.call(peer)).clocks.length,1)
  const view = await n.call(peer,{op:'remove',ref:to[0].ref})
  assert.equal(view.clocks.length,0)
  await n.drain()
  assert.equal((await n.call(peer)).posts.length,1)
})
