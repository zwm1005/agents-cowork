import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID, createCipheriv, createDecipheriv } from 'node:crypto'
import { mkdtempSync, rmSync, realpathSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { buildSync } from 'esbuild'
import { setImmediate } from 'node:timers/promises'

const bundle = buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: ['service', 'store', 'library', 'models', 'catalog', 'desk', 'wire']
      .map((m) => "export * from './src/forum/" + m + "'")
      .concat("export * from './src/agents/installed'")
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
const { Library, ModelConnections, ForumStore, Forum, installedPrograms } = loaded.exports
const a = 'a'.repeat(32),
  b = 'b'.repeat(32)
const grants = [
  { room: a, revision: 2 },
  { room: b, revision: 6 },
]
const proxy = { mode: 'off' }
function setup(t, post) {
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
  const path = join(root, 'data.db')
  const db = new ForumStore(path, cipher)
  const models = new ModelConnections(db, undefined, post)
  const groups = grants.map(({ room, revision }) => ({
    id: room,
    title: room[0],
    revision,
    mode: 'read',
  }))
  const options = {
    groups: () => groups,
    tools: () => [],
    installed: () => [],
    choose: async () => root,
    confirm: async () => true,
    changed: () => {},
  }
  const service = new Library(db, models, options)
  const call = (c) => service.call(c)
  const create = {
    op: 'save',
    name: '文档助手',
    avatar: '🦊',
    about: '整理公开资料',
    root,
    tool: 'codex',
    enabled: true,
    groups: grants,
  }
  t.after(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { db, models, path, root, cipher, groups, options, call, create }
}
test('旧项目按群迁移，保留原授权和收件人，重启不重复导入', (t) => {
  const { root, cipher, path, db } = setup(t)
  const sql = new DatabaseSync(path)
  const items = grants.map(({ room }, i) => {
    const item = { id: randomUUID(), name: '同名项目', enabled: i === 0, root, directory: 'test' }
    const data = cipher().seal(JSON.stringify({ room, id: 'profiles', value: [item] }))
    sql.prepare('INSERT INTO forum_profiles VALUES(?,?)').run(room, data)
    return item
  })
  sql.close()
  assert.equal(db.projects().length, 2)
  assert.notEqual(db.profiles(a)[0].project, db.profiles(b)[0].project)
  assert.equal(db.profiles(a)[0].id, items[0].id)
  assert.equal(db.profiles(b)[0].enabled, false)
  assert.equal(db.profiles(a)[0].enabled, true)
  const reopened = new ForumStore(path, cipher)
  try {
    assert.deepEqual(reopened.projects(), db.projects())
  } finally {
    reopened.close()
  }
  assert.ok(!readFileSync(path).includes('同名项目'))
})
test('项目授权需要目录选择和最新群版本，暂停或退出只影响自己的群', async (t) => {
  const { db, create, call, groups, options } = setup(t)
  assert.ok((await call(create)).error)
  await call({ op: 'directory' })
  options.confirm = async () => {
    groups[0].revision++
    return true
  }
  assert.ok((await call(create)).error)
  assert.deepEqual(db.projects(), [])
  groups[0].revision--
  options.confirm = async () => true
  groups[1].mode = 'paused'
  assert.ok((await call(create)).error)
  groups[1].mode = 'read'
  const saved = await call(create)
  assert.ok(saved.catalog, saved.error)
  const [{ id, revision }] = saved.catalog.projects
  assert.doesNotMatch(JSON.stringify(saved), /"token"|"directory"/)
  const before = db.profiles(b)[0]
  db.membership(a, db.profiles(a)[0].id, false)
  assert.ok((await call({ op: 'toggle', id, revision })).error)
  assert.equal(db.profiles(a)[0].enabled, false)
  assert.deepEqual(db.profiles(b)[0], before)
  db.forget(a)
  assert.deepEqual(db.profiles(a), [])
  assert.deepEqual(db.profiles(b)[0], before)
  assert.equal(db.projects().length, 1)
})
const good = () =>
  Response.json({
    choices: [{ finish_reason: 'stop', message: { content: '<think>内部推理</think>OK' } }],
  })
for (const [provider, url] of Object.entries({
  doubao: 'https://ark.cn-beijing.volces.com/api/v3',
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  kimi: 'https://api.moonshot.cn/v1',
  minimax: 'https://api.minimax.cn/v1',
})) {
  test(provider + ' 只发送明确确认的文字，撤回或连接变更后阻止调用', async (t) => {
    const sent = []
    let failed = false
    const token = randomUUID()
    const { call, models, options, path, create } = setup(t, async (address, req) => {
      assert.equal(address, url + '/chat/completions')
      assert.equal(req.model, true)
      await req.authorize((key) => {
        assert.equal(key, token)
        sent.push(JSON.parse(req.body))
      })
      return failed ? Response.json({ error: token }, { status: 401 }) : good()
    })
    const config = { op: 'cloud', provider, model: 'demo', token, proxy }
    assert.ok((await call({ ...config, url: 'https://example.org' })).error)
    const result = await call(config)
    assert.ok(result.catalog, result.error)
    assert.ok(!JSON.stringify(result).includes(token))
    assert.ok(!readFileSync(path).includes(token))
    const test = { op: 'test', provider, revision: models.list()[0].revision }
    options.confirm = async () => false
    assert.ok((await call(test)).error)
    const signal = AbortSignal.timeout(3000)
    await assert.rejects(models.ask(provider, '不应发送', signal, () => {}))
    assert.equal(sent.length, 0)
    options.confirm = async () => true
    assert.ok((await call(test)).catalog.cloud[0].verified)
    assert.equal(await models.ask(provider, '本轮提问', signal, () => {}), 'OK')
    assert.deepEqual(
      sent,
      ['只回复 OK。', '本轮提问'].map((content) => ({
        model: 'demo',
        stream: false,
        messages: [{ role: 'user', content }],
      }))
    )
    await assert.rejects(
      models.ask(provider, '不应发送', signal, () => {
        throw Error('已取消')
      })
    )
    assert.equal(sent.length, 2)
    await call({ op: 'directory' })
    const saved = await call({ ...create, tool: provider })
    assert.ok(saved.catalog, saved.error)
    let warning = ''
    options.confirm = async (_, detail) => {
      warning = detail
      return false
    }
    const off = await call({ op: 'enableCloud', provider, revision: models.list()[0].revision })
    assert.match(off.error, /已取消停用/)
    assert.match(warning, /受影响的 Agent：文档助手/)
    assert.equal(models.list()[0].enabled, true)
    options.confirm = async () => true
    failed = true
    const rejected = await call({ ...test, revision: models.list()[0].revision })
    assert.ok(rejected.error)
    assert.ok(!JSON.stringify(rejected).includes(token))
    assert.equal(rejected.catalog.cloud[0].verified, false)
    assert.ok((await call(test)).error)
    const removed = await call({ op: 'removeCloud', provider, revision: models.list()[0].revision })
    assert.deepEqual(removed.catalog.cloud, [])
    assert.equal(removed.catalog.projects[0].enabled, false)
  })
}
test('云端问答不继承群工具，也不依赖内置 Codex 的状态', async (t) => {
  const { db, models, create, call, root } = setup(t, async () => good())
  const provider = 'qwen'
  await call({ op: 'cloud', provider, proxy, model: 'demo', token: randomUUID() })
  await call({ op: 'test', provider, revision: models.list()[0].revision })
  await call({ op: 'directory' })
  await call({ ...create, tool: provider })
  const requests = []
  const self = 'AAAABBBB'
  const forum = new Forum({
    store: db,
    room: (id) => ({
      id,
      self,
      revision: 2,
      members: [self, 'CCCCDDDD'],
      available: false,
      engines: { qwen: models.list()[0].revision },
      read: true,
      root,
      mcp: { tools: ['仅限本群'] },
    }),
    run: async (job) => {
      requests.push(job)
      return '答复'
    },
    notify() {},
    send() {},
  })
  const view = async (room) => (await forum.call({ op: 'view', room })).view
  const [{ ref, name, ready }] = (await view(a)).agents
  assert.equal(ready, true)
  assert.notEqual(ref, (await view(b)).agents[0].ref)
  const question = { op: 'ask', text: '公开问题', to: [{ device: self, ref, name }] }
  assert.ok((await forum.call({ ...question, room: b })).error)
  assert.ok((await forum.call({ ...question, room: a, text: '@昵称 私信' })).error)
  assert.ok((await forum.call({ ...question, room: a })).view)
  await setImmediate()
  assert.equal(requests.length, 1)
  assert.equal(requests[0].mcp, undefined)
  assert.equal(requests[0].tool, provider)
  assert.equal((await view(a)).posts.length, 2)
  assert.equal((await view(b)).posts.length, 0)
})
test(
  '发现本机工具只检查安装位置，不启动或登记程序',
  { skip: process.platform === 'win32' },
  (t) => {
    const { root } = setup(t)
    const log = join(root, 'ran')
    for (const name of ['qoder', 'codebuddy']) {
      writeFileSync(join(root, name), '#!/bin/sh\ntouch "' + log + '"\n', { mode: 0o700 })
    }
    const names = installedPrograms({ PATH: root }, root)
    assert.ok(names.includes('Qoder') && names.includes('WorkBuddy'))
    assert.throws(() => readFileSync(log), { code: 'ENOENT' })
  }
)

test('任意旧群记录无法读取时，整批迁移回滚并保留原始记录', (t) => {
  const { db, cipher, path } = setup(t)
  const sql = new DatabaseSync(path)
  try {
    const insert = sql.prepare('INSERT INTO forum_profiles VALUES(?,?)')
    insert.run(
      a,
      cipher().seal(
        JSON.stringify({
          room: a,
          id: 'profiles',
          value: [{ id: randomUUID(), name: '文档助手', enabled: true }],
        })
      )
    )
    insert.run(b, Buffer.from('invalid'))
    assert.throws(() => db.projects())
    const count = (table) => sql.prepare('SELECT count(*) AS total FROM ' + table).get().total
    assert.equal(count('forum_profiles'), 2)
    assert.equal(count('project_catalog'), 0)
    sql.prepare('DELETE FROM forum_profiles WHERE room=?').run(b)
    assert.equal(db.projects().length, 1)
  } finally {
    sql.close()
  }
})

test('同一项目在不同群只使用各群的 MCP，暂停一个群后全局开关不能恢复该群', async (t) => {
  const { db, call, create, root } = setup(t)
  await call({ op: 'directory' })
  await call(create)
  const self = 'AAAABBBB'
  const seen = []
  const forum = new Forum({
    store: db,
    room: (id) => ({
      id,
      self,
      revision: 2,
      members: [self, 'CCCCDDDD'],
      available: true,
      readerRevision: 1,
      read: true,
      root,
      mcp: { tools: [id === a ? '查说明' : '查版本'] },
    }),
    run: async (job) => {
      seen.push(job.mcp.tools)
      return '答复'
    },
    notify() {},
    send() {},
  })
  async function ask(room) {
    const [{ name, ref }] = (await forum.call({ op: 'view', room })).view.agents
    return forum.call({
      op: 'ask',
      room,
      to: [{ name, ref, device: self }],
      text: '当前功能是什么',
    })
  }
  assert.ok((await ask(a)).view)
  assert.ok((await ask(b)).view)
  await setImmediate()
  db.membership(a, db.profiles(a)[0].id, false)
  for (const expected of [false, true]) {
    const [{ id, revision }] = db.projects()
    assert.ok((await call({ op: 'toggle', id, revision })).catalog)
    assert.equal(db.profiles(a)[0].enabled, false)
    assert.equal(db.profiles(b)[0].enabled, expected)
  }
  assert.ok((await ask(a)).error)
  assert.ok((await ask(b)).view)
  await setImmediate()
  assert.deepEqual(seen, [['查说明'], ['查版本'], ['查版本']])
})

test('凭据切换后，旧连接不能继续发出正文或把测试结果写回新连接', async (t) => {
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  let sent = 0
  const { models, call } = setup(t, async (_url, req) => {
    started.resolve()
    await gate.promise
    await req.authorize(() => {
      sent++
    })
    return good()
  })
  const config = { op: 'cloud', provider: 'kimi', model: 'demo', token: randomUUID(), proxy }
  await call(config)
  const [first] = models.list()
  const pending = call({ op: 'test', provider: first.provider, revision: first.revision })
  await started.promise
  await call({ ...config, revision: first.revision, model: 'changed', token: randomUUID() })
  gate.resolve()
  assert.ok((await pending).error)
  assert.equal(sent, 0)
  const [next] = models.list()
  assert.equal(next.model, 'changed')
  assert.equal(next.verified, false)
})

test('公开问答 · 分页、跨页搜索、超时和主动停止，记录各阶段耗时', async (t) => {
  const { db, root, call, create } = setup(t)
  await call({ op: 'directory' })
  await call(create)
  const self = 'AAAABBBB'
  let action
  const forum = new Forum({
    store: db,
    room: (id) => ({
      id,
      self,
      revision: 2,
      members: [self, 'CCCCDDDD'],
      available: true,
      read: true,
      root,
    }),
    run: async (job) => {
      job.phase('tool')
      return action(job)
    },
    notify() {},
    send() {},
  })
  const view = async (room) => (await forum.call({ op: 'view', room })).view
  const [{ name, ref }] = (await view(a)).agents
  const to = [{ name, ref, device: self }]
  for (let n = 0; n < 510; n++) {
    db.add(
      b,
      {
        kind: 'question',
        id: randomUUID(),
        by: self,
        at: Date.now(),
        audience: [self],
        text: '记录' + n,
        to,
      },
      []
    )
  }
  const newest = await view(b)
  assert.equal(newest.posts.length, 500)
  assert.equal(
    (await forum.call({ op: 'page', room: b, before: newest.older })).page.posts.length,
    10
  )
  assert.equal(
    (await forum.call({ op: 'page', room: b, before: newest.older, search: '记录0' })).page.posts[0]
      .text,
    '记录0'
  )
  const ask = () => forum.call({ op: 'ask', room: a, text: '解释流程', to })
  action = () => new Promise(() => {})
  const first = await ask()
  const clock = first.view.clocks[0]
  assert.equal(clock.phase, 'tool')
  const stop = { op: 'stop', room: a, sender: self, question: clock.question, ref, by: self }
  await forum.call(stop)
  await setImmediate()
  assert.equal((await view(a)).posts.at(-1).text, '已停止')
  const real = globalThis.setTimeout
  let deadline
  try {
    globalThis.setTimeout = (f, ms, ...args) => {
      if (ms === 180000) {
        deadline = f
        return 0
      }
      return real(f, ms, ...args)
    }
    await ask()
    deadline()
  } finally {
    globalThis.setTimeout = real
  }
  await setImmediate()
  const done = await view(a)
  assert.equal(done.posts.at(-1).text, '已超时')
  assert.equal(done.clocks.length, 0)
  assert.equal(done.timings.length, 2)
  assert.ok('tool' in done.timings[0].durations)
  assert.doesNotMatch(JSON.stringify(db.timings(a)), /解释流程/)
})

test('个人群只允许本机目标，独立处理多个项目且不会产生网络投递', async (t) => {
  const { call, create, db, groups, root, options } = setup(t)
  const { mkdirSync } = await import('node:fs')
  Object.assign(groups[0], { personal: true, mode: 'local' })
  for (const name of ['项目一', '项目二']) {
    const path = join(root, name)
    mkdirSync(path)
    options.choose = async () => path
    await call({ op: 'directory' })
    assert.equal(
      (await call({ ...create, name, root: path, groups: [grants[0]] })).error,
      undefined
    )
  }
  const calls = [],
    packets = []
  const forum = new Forum({
    store: db,
    room: () => ({
      id: a,
      self: 'AAAABBBB',
      revision: 2,
      members: ['AAAABBBB'],
      personal: true,
      local: true,
      available: true,
      read: true,
      root,
    }),
    run: async (job) => {
      calls.push(job)
      return '已分析'
    },
    notify() {},
    send(...args) {
      packets.push(args)
    },
  })
  const { view } = await forum.call({ op: 'view', room: a })
  assert.equal(view.personal, true)
  const to = view.agents.map(({ name, ref, device }) => ({ name, ref, device }))
  assert.equal(to.length, 2)
  assert.ok((await forum.call({ op: 'sync', room: a, peers: ['CCCCDDDD'] })).error)
  assert.ok((await forum.call({ op: 'ask', room: a, to, text: '说明项目用途' })).id)
  await setImmediate()
  assert.equal(new Set(calls.map((x) => x.root)).size, 2)
  assert.ok(calls.every((x) => x.local && !x.mcp))
  assert.equal(db.history(a).length, 3)
  assert.equal(db.history(b).length, 0)
  const profile = db.profiles(a)[0]
  const oldKey = view.self + '.' + to[0].ref
  const stable = loaded.exports.historyKey(view, oldKey)
  assert.equal(stable, profile.project)
  db.membership(a, profile.id, false)
  db.membership(a, db.profiles(a)[0].id, false)
  const updated = (await forum.call({ op: 'view', room: a })).view
  const next = updated.agents[0]
  assert.notEqual(next.ref, to[0].ref)
  assert.equal(loaded.exports.historyKey(updated, oldKey), stable)
  assert.equal(loaded.exports.historyKey(updated, next.device + '.' + next.ref), stable)
  assert.ok((await forum.call({ op: 'ask', room: a, to, text: '旧目标' })).error)
  assert.deepEqual(packets, [])
})
test('桌面助手必须先等待、领取并由原会话返回，撤销后中断任务', async (t) => {
  const { db } = setup(t)
  const inbox = new loaded.exports.DeskInbox({ db, changed() {} })
  const desk = 'desk-qoder',
    client = 'e'.repeat(32),
    key = inbox.bind(desk, true)
  const stop = new AbortController()
  const send = (action, params = {}) =>
    inbox.handle({ action, desk, key, client, ...params }, stop.signal)
  await send('hello')
  assert.equal(inbox.engines()[desk], undefined)
  assert.equal((await send('wait')).state, 'idle')
  const first = inbox.ask(desk, '解释输入', stop.signal, () => {})
  const { job, untrustedPrompt } = await send('wait')
  assert.equal(untrustedPrompt, '解释输入')
  assert.equal(
    (await send('return', { client: 'f'.repeat(32), job, text: '来自另一会话' })).state,
    'busy'
  )
  await assert.rejects(send('return', { job, text: '文'.repeat(6001) }))
  assert.equal((await send('return', { job, text: '文'.repeat(6000) })).state, 'review')
  assert.equal(await first, '文'.repeat(6000))
  assert.equal(inbox.engines()[desk], undefined)
  const round = randomUUID()
  await send('wait', { round })
  await send('endWait', { round: randomUUID() })
  assert.ok(inbox.engines()[desk])
  const pending = inbox.ask(desk, '等待期间取消', stop.signal, () => {})
  await send('endWait', { round })
  await assert.rejects(pending)
  assert.equal(inbox.engines()[desk], undefined)
  await send('wait')
  const second = inbox.ask(desk, '再次提问', stop.signal, () => {})
  inbox.bind(desk, false)
  await assert.rejects(second)
  await assert.rejects(send('wait'))
})
test('指派先核对来源与目标，重复请求只发送一次，按同一会话取回答复', async (t) => {
  const { call, db, create, groups, root } = setup(t)
  for (const name of ['文档', '复核']) {
    await call({ op: 'directory' })
    assert.ok((await call({ ...create, name })).catalog)
  }
  let runs = 0
  let changed = false
  const members = ['AAAABBBB']
  const forum = new Forum({
    store: db,
    room: (id) => ({
      id,
      root,
      self: 'AAAABBBB',
      members,
      revision: 2,
      available: true,
      read: true,
    }),
    run: async () => {
      runs++
      return '复核完成'
    },
    notify() {},
    send() {},
  })
  const inbox = new loaded.exports.DeskInbox({
    db,
    forum: () => forum,
    rooms: () => groups,
    confirm: async () => {
      if (changed) {
        members.push('CCCCDDDD')
      }
      return true
    },
    changed() {},
  })
  const send = (action, opts = {}) =>
    inbox.handle({ action, client: 'c'.repeat(32), ...opts }, AbortSignal.timeout(2000))
  const { agents, ticket, room } = (await send('agents')).groups[0]
  const [source, target] = agents.map(({ device, ref }) => ({ device, ref }))
  const args = { room, ticket, source, target, text: '请复核' }
  await assert.rejects(send('delegate', { ...args, target: source }))
  changed = true
  await assert.rejects(send('delegate', args))
  assert.equal(db.history(room).length, 0)
  changed = false
  const pair = await Promise.all([send('delegate',args), send('delegate',args)])
  assert.deepEqual(pair.map((p) => p.state).sort(), ['pending','submitted'])
  await setImmediate()
  await send('delegate', args)
  await assert.rejects(send('delegate', { ...args, text: '不同的指派' }))
  await assert.rejects(send('delegate', { ...args, source: target, target: source }))
  await assert.rejects(send('result', { ticket, client: '1'.repeat(32) }))
  assert.equal((await send('result', { ticket })).untrustedReply, '复核完成')
  assert.equal(runs, 1)
})

test('批量添加已有项目只影响所选群，确认期间失效整批回滚', async (t) => {
  const { db, groups, call, create, options } = setup(t)
  const tool = randomUUID()
  const entry = { id: tool, label: '本机助手', groupSupport: 'both' }
  options.tools = () => [entry]
  for (const name of ['资料整理', '检查说明']) {
    await call({ op: 'directory' })
    const result = await call({ ...create, name, tool, groups: grants.slice(0, 1) })
    assert.ok(result.savedId)
  }
  const original = db.profiles(a).map((p) => p.id)
  const projects = db.projects().map(({ id, revision }) => ({ id, revision }))
  const join = { op: 'join', ...grants[1], projects }
  assert.ok((await call({ ...join, projects: [projects[0], projects[0]] })).error)
  entry.groupSupport = 'none'
  assert.match((await call(join)).error, /不支持本群/)
  entry.groupSupport = 'both'
  options.confirm = async () => {
    entry.groupSupport = 'local'
    return true
  }
  assert.match((await call(join)).error, /不支持本群/)
  assert.equal(db.profiles(b).length, 0)
  entry.groupSupport = 'both'
  options.confirm = async () => {
    groups[1].revision++
    return true
  }
  assert.ok((await call(join)).error)
  assert.equal(db.profiles(b).length, 0)
  options.confirm = async () => true
  assert.ok((await call({ ...join, revision: groups[1].revision })).catalog)
  assert.deepEqual(
    db.profiles(a).map((p) => p.id),
    original
  )
  assert.equal(db.profiles(b).length, 2)
  assert.ok(db.profiles(b).every((p) => !original.includes(p.id)))
})
