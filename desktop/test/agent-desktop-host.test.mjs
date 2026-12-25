import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  renameSync,
  symlinkSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { stringify } from 'smol-toml'
import { codex, fixture, unix } from './agent-programs-fixture.mjs'

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-agent-system-')))
after(() => rmSync(dir, { recursive: true, force: true }))
const outfile = join(dir, 'desktop.cjs')
await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
   export {Rooms,codec} from './src/room-store'
   export {History} from './src/history'
   export {createDesktopAgents} from './src/agents/desktop-host'
   export {phoneWorkspaces} from './src/agents/phone-workspace'
   export {AutoClient} from './src/auto-client'
 `,
  },
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  define: {
    'process.env.DESK_TEST_HOME': JSON.stringify(dir),
    'process.env.DESK_TEST_VAULT': JSON.stringify(randomBytes(32).toString('hex')),
  },
  plugins: [
    {
      name: 'test-vault',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export const app={isPackaged:false},safeStorage={}',
        }))
      },
    },
  ],
})
const { Rooms, History, codec, createDesktopAgents, phoneWorkspaces, AutoClient } = createRequire(
  import.meta.url
)(outfile)
const self = 'AAAAAAAA',
  principal = 'BBBBBBBB',
  third = 'CCCCCCCC',
  id = 'a'.repeat(32),
  project = 'orders-demo'
const key = (c) => c.repeat(87) + '='
function setup(t) {
  const p = fixture(codex)
  const rooms = new Rooms(
    join(p.dir, 'groups.v1.dat'),
    () => ({ device: self }),
    writeFileSync,
    () => p.root
  )
  const room = {
    id,
    project,
    self,
    privateKey: 'private',
    signer: key('F'),
    seed: '0'.repeat(64),
    directory: {
      entries: [self, principal, third].map((device) => ({
        device,
        name: device,
        key: key(device[0]),
      })),
      signature: 'K'.repeat(86) + '==',
    },
  }
  rooms.save({ room, activate: true })
  const history = new History(':memory:', codec)
  const accepted = []
  const options = {
    data: p.dir,
    principal: self,
    codexHome: p.home,
    locateCodex: async () => p.cli,
    network: async () => ({}),
    localDsh: async () => undefined,
    rooms,
    history,
    codec,
    write: writeFileSync,
    connected: () => true,
    enabled: () => false,
    invalidate: () => {},
    accepted: (q) => accepted.push(q),
    changed: () => {},
    choose: async (target) => (target === 'workspace' ? p.root : p.cli),
    confirm: async () => options.approve !== false,
    workspaces: phoneWorkspaces(p.dir),
  }
  let host = createDesktopAgents(options)
  t.after(async () => {
    await host.close()
    history.close()
  })
  const call = (c) => host.call(c)
  const status = async () => {
    const s = await call({ op: 'status' })
    assert.equal(s.ok, true, s.error)
    return s.state
  }
  async function settled(index = 0) {
    const deadline = Date.now() + 5000
    for (;;) {
      const state = await status()
      if (state.agents[index].status !== 'checking') {
        return state
      }
      assert.ok(Date.now() < deadline, '连接检测未结束')
      await delay(10)
    }
  }
  async function probe() {
    const agentRef = (await status()).agents[0].agentRef
    const result = await call({ op: 'probe', agentRef })
    assert.equal(result.state?.agents[0].status, 'ready', result.error)
    return agentRef
  }
  function grant(revision = 0, mode = 'groupRead', agentRef) {
    return call({ op: 'groupGrant', groupId: id, principal, revision, mode, agentRef })
  }
  return {
    options,
    p,
    get host() {
      return host
    },
    status,
    settled,
    grant,
    history,
    call,
    probe,
    accepted,
    rooms,
    room,
    async restart() {
      await host.close()
      host = createDesktopAgents(options)
    },
  }
}

test(
  '设置 · 主进程限定系统选择的文件和目录，拒绝添加越权字段、同名、移除内置程序',
  unix,
  async (t) => {
    const h = setup(t)
    const first = await h.status()
    assert.equal(first.outbound, false)
    assert.equal(first.agents.length, 2)
    assert.equal(first.agents[0].status, 'pending')
    const { agentRef } = first.agents[0]
    for (const c of [
      { op: 'remove', agentRef },
      { op: 'status', principal },
      { op: 'workspace', agentRef, path: h.p.root },
    ]) {
      assert.equal((await h.call(c)).ok, false)
    }
    const program = {
      op: 'register',
      source: 'custom',
      kind: 'acp',
      label: '我的程序',
      args: ['--acp'],
      path: h.p.cli,
      networkRef: 'direct',
    }
    assert.equal((await h.call(program)).ok, false)
    assert.equal((await h.call({ op: 'choose', target: 'program' })).path, program.path)
    assert.equal((await h.call({ ...program, label: 'Codex' })).ok, false)
    assert.equal((await h.call(program)).state.agents.length, 3)
    assert.equal(readFileSync(join(h.p.dir, 'agents.v1.dat'), 'utf8').includes('我的程序'), false)
    await h.restart()
    assert.equal((await h.status()).agents[2].label, program.label)
  }
)

test(
  '群切换 · 取消切换保留原名单，MCP 未启用也能显式授予只读，真实子进程分两步处理且不重复执行',
  unix,
  async (t) => {
    const h = setup(t)
    await h.probe()
    h.options.approve = false
    assert.equal((await h.grant()).ok, false)
    assert.deepEqual(h.rooms.list()[0].allowed, [principal, third])
    h.options.approve = true
    const result = await h.grant()
    assert.equal(result.ok, true, result.error)
    const group = result.state.groups[0]
    assert.equal(group.migration, 'active')
    assert.deepEqual(h.rooms.list()[0].allowed, [])
    const revision = group.members[0].revision
    assert.deepEqual(h.host.decorate(h.rooms.list())[0].agentGrants, { [principal]: revision })
    assert.equal((await h.grant(0, 'off')).ok, false)
    const req = {
      room: id,
      id: 'd'.repeat(32),
      text: '请分析这个项目',
      device: principal,
      project,
      agentRevision: revision,
    }
    h.history.write(id, [
      {
        type: 'task',
        id: req.id,
        project,
        peer: principal,
        mine: false,
        text: req.text,
        at: Date.now(),
      },
    ])
    const run = (q) =>
      h.host.router.enqueue(
        q,
        () => {},
        () => {}
      )
    assert.equal((await run({ ...req, agentRevision: revision - 1 })).kind, 'manual')
    const reply = await run(req)
    const state = await h.status()
    assert.equal(reply.kind, 'result', JSON.stringify({ reply, runs: state.runs }))
    assert.match(reply.text, /只读分析/)
    assert.equal(state.runs.length, 2)
    assert.equal(h.accepted.length, 1)
    await run(req)
    assert.equal(readFileSync(h.p.log, 'utf8').split('"turn/start"').length - 1, 2)
    await h.restart()
    assert.equal((await h.settled()).agents[0].status, 'ready')
    assert.deepEqual(h.host.decorate(h.rooms.list())[0].agentGrants, { [principal]: revision })
    assert.equal(h.host.valid(id, principal, revision), true)
    assert.equal((await h.grant(revision, 'off')).ok, true)
    assert.deepEqual(h.host.decorate(h.rooms.list())[0].agentGrants, {})
  }
)

test(
  '群切换 · 中断停留在暂停，重启后显式恢复，停用实例使授权失效，重新启用不会自动恢复',
  unix,
  async (t) => {
    const h = setup(t)
    const agentRef = await h.probe()
    const allow = h.rooms.allow
    h.rooms.allow = () => {
      throw Error('模拟写入中断')
    }
    assert.equal((await h.grant()).ok, false)
    assert.equal((await h.status()).groups[0].migration, 'pending')
    assert.deepEqual(h.host.decorate(h.rooms.list())[0].allowed, [])
    h.rooms.allow = allow
    await h.restart()
    await h.probe()
    assert.equal((await h.grant()).ok, false)
    const pending = (await h.status()).groups[0].members[0]
    assert.equal((await h.grant(pending.revision)).ok, true)
    assert.equal((await h.call({ op: 'setEnabled', agentRef, enabled: false })).ok, true)
    assert.equal((await h.status()).groups[0].members[0].mode, 'off')
    await h.call({ op: 'setEnabled', agentRef, enabled: true })
    await h.probe()
    assert.deepEqual(h.host.decorate(h.rooms.list())[0].allowed, [])
  }
)

test(
  '群成员只读工具 · 检测、授权、隔离分析、收紧上限和撤销贯通，工具不传给意图判断',
  unix,
  async (t) => {
    const h = setup(t)
    const source = join(h.p.home, 'example.cjs')
    writeFileSync(
      source,
      `
    const reader=require('node:readline').createInterface({input:process.stdin})
    reader.on('line',line=>{
      const {id,method,params}=JSON.parse(line)
      if (id===undefined){
        return
      }
      const result=method==='initialize'?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'example',version:'1.0'}}:
        {tools:[{name:'search',inputSchema:{type:'object'},annotations:{readOnlyHint:true}}]}
      console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
    })
  `
    )
    writeFileSync(
      join(h.p.home, 'config.toml'),
      stringify({ mcp_servers: { example: { command: process.execPath, args: [source] } } })
    )
    await h.probe()
    assert.deepEqual((await h.call({ op: 'mcpServers' })).mcpServers, ['example'])
    const { mcpCatalog: mcp } = await h.call({ op: 'mcpTools', server: 'example' })
    assert.equal(mcp.tools[0].name, 'search')
    const command = {
      op: 'groupGrant',
      groupId: id,
      principal,
      revision: 0,
      mode: 'groupRead',
      mcp,
    }
    const edited = await h.call(command)
    assert.ok(edited.ok, edited.error)
    const member = edited.state.groups[0].members[0]
    assert.deepEqual(member.mcp, mcp)
    assert.ok(!edited.state.groups[0].members[1].mcp)
    async function ask(n, agentRevision) {
      const q = {
        room: id,
        id: String(n).repeat(32),
        text: '请查询示例条目',
        device: principal,
        project,
        agentRevision,
      }
      h.history.write(id, [
        {
          type: 'task',
          id: q.id,
          project,
          peer: principal,
          text: q.text,
          mine: false,
          at: Date.now(),
        },
      ])
      return h.host.router.enqueue(
        q,
        () => {},
        () => {}
      )
    }
    const starts = () =>
      readFileSync(h.p.log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter((m) => m.method === 'thread/start')
    const answer = await ask(1, member.revision)
    assert.equal(answer.kind, 'result', answer.note)
    assert.ok(!starts().at(-2).params.dynamicTools)
    assert.equal(starts().at(-1).params.dynamicTools[0].name, 'cowork_query_0')
    const limit = (limit, revision) => {
      h.rooms.save(
        {
          room: { ...h.room, directory: { ...h.room.directory, policy: { limit, revision } } },
          activate: false,
        },
        h.host.switched
      )
      h.host.sync(id, true)
    }
    const count = starts().length
    limit('read', 1)
    assert.throws(() => h.host.valid(id, principal, member.revision), /上限/)
    assert.deepEqual(h.host.decorate(h.rooms.list())[0].allowed, [])
    assert.equal((await ask(2, member.revision)).kind, 'manual')
    assert.equal(starts().length, count)
    assert.equal((await h.call({ ...command, revision: member.revision })).ok, false)
    const cleared = await h.grant(member.revision)
    assert.equal(cleared.ok, true, cleared.error)
    const clean = cleared.state.groups[0].members[0]
    assert.ok(!clean.mcp)
    assert.notEqual(clean.revision, member.revision)
    limit('full', 2)
    assert.equal((await ask(3, clean.revision)).kind, 'result')
    assert.ok(!starts().at(-1).params.dynamicTools)
  }
)
test('离线队列 · 原授权复检时保留结果，恢复后只发送一次，撤权丢弃', async () => {
  const sent = []
  const reqs = []
  const client = new AutoClient(
    {
      runAuto: async (req) => {
        reqs.push(req)
        return { kind: 'result', text: '本轮回答' }
      },
    },
    { project, channel: () => 'online', send: (_, row) => sent.push(row.id) },
    () => {}
  )
  const pending = { [principal]: 7 }
  client.policy(id, [], {}, pending)
  client.restore([
    {
      id: 'saved',
      type: 'task',
      peer: principal,
      result: '已生成',
      automation: 'ready',
      agentRevision: 7,
    },
  ])
  await client.receive('new', principal, '新问题')
  await client.receive('unauthorized', third, '不应执行')
  assert.equal(reqs.length, 1)
  assert.equal(reqs[0].agentRevision, 7)
  client.flush()
  assert.deepEqual(sent, [])
  client.policy(id, [principal], pending)
  client.flush()
  client.flush()
  assert.deepEqual(sent, ['saved', 'new'])
  client.policy(id, [], {}, pending)
  client.policy(id, [], {})
  client.policy(id, [principal], { [principal]: 8 })
  client.flush()
  assert.deepEqual(sent, ['saved', 'new'])
})

test('离线队列 · 换授权后仅保留人工回复，原自动结果不再补发', () => {
  const sent = []
  let rows = [
    {
      id: 'old',
      peer: principal,
      type: 'task',
      mine: false,
      automation: 'ready',
      result: '旧回复',
      agentRevision: 1,
    },
    { id: 'manual', peer: principal, type: 'task', mine: false, result: '人工' },
  ]
  const client = new AutoClient(
    {},
    { project, channel: () => true, send: (_, data) => sent.push(data) },
    (fn) => (rows = fn(rows))
  )
  client.policy(id, [principal], { [principal]: 2 })
  client.restore(rows)
  client.flush()
  assert.deepEqual(
    sent.map((item) => item.id),
    ['manual']
  )
  assert.equal(rows[0].cancelled, true)
})

test('本机试运行 · 旧手机服务仅阻止共享项目，空白临时目录仍可试运行', unix, async (t) => {
  const h = setup(t)
  const agentRef = await h.probe()
  writeFileSync(join(h.p.dir, 'admin.sock'), '')
  assert.throws(() => h.options.workspaces.tryAcquire(h.p.root), /旧手机服务/)
  const result = await h.call({ op: 'trial', agentRef, text: '测试' })
  assert.equal(result.ok, true, result.error)
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const run = (await h.status()).runs[0]
    if (run && !run.canCancel) {
      assert.equal(run.state, 'completed')
      assert.throws(() => h.options.workspaces.tryAcquire(h.p.root), /旧手机服务/)
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.fail('未能完成临时目录试运行')
})

test('执行记录 · 活跃占用不允许解锁，隔离后仍需本机确认，重复释放无效', unix, async (t) => {
  const h = setup(t)
  const lock = h.options.workspaces
  const lease = lock.tryAcquire(h.p.root)
  assert.ok(lease)
  const command = { op: 'confirmStopped', id: lease.id }
  assert.deepEqual((await h.status()).holds, [])
  assert.equal((await h.call(command)).ok, false)
  lease.quarantine()
  assert.equal((await h.status()).holds[0].id, lease.id)
  h.options.approve = false
  assert.equal((await h.call(command)).ok, false)
  assert.equal(lock.tryAcquire(h.p.root), undefined)
  h.options.approve = true
  assert.equal((await h.call(command)).ok, true)
  assert.equal((await h.call(command)).ok, false)
  const next = lock.tryAcquire(h.p.root)
  assert.ok(next)
  next.release()
})

test('U12 分项回退保留实例、群授权和只读入口，仅复检已确认的内置程序', unix, async (t) => {
  const h = setup(t)
  const { rollout } = await h.status()
  assert.deepEqual(rollout, { programs: true, writes: true, phone: true })
  const agentRef = await h.probe()
  const path = (await h.call({ op: 'choose', target: 'workspace' })).path
  assert.ok(path)
  assert.equal((await h.call({ op: 'workspace', agentRef, path })).ok, true)
  const grant = await h.grant(0, 'local', agentRef)
  assert.equal(grant.ok, true, grant.error)
  const { revision } = grant.state.groups[0].members[0]
  const program = {
    op: 'register',
    source: 'custom',
    kind: 'acp',
    label: '回退测试',
    args: [],
    path: h.p.cli,
    networkRef: 'direct',
  }
  await h.call({ op: 'choose', target: 'program' })
  const saved = await h.call(program)
  assert.equal(saved.ok, true, saved.error)
  const independent = saved.state.agents[2].agentRef
  h.options.rollout = { ...rollout, programs: false }
  await h.restart()
  assert.match((await h.call({ op: 'probe', agentRef: independent })).error, /独立程序已暂停/)
  assert.match((await h.call(program)).error, /独立程序已暂停/)
  await h.probe()
  assert.deepEqual(h.host.decorate(h.rooms.list())[0].agentGrants, { [principal]: revision })
  h.options.rollout = { ...rollout, writes: false }
  await h.restart()
  await h.probe()
  assert.deepEqual(h.host.decorate(h.rooms.list())[0].agentGrants, {})
  assert.equal((await h.status()).groups[0].members[0].available, false)
  // 即使队列仍持有停写前的授权版本，也不能把这条消息先发去模型做意图检查。
  const q = {
    room: id,
    id: 'a'.repeat(32),
    text: '停写前的排队请求',
    device: principal,
    project,
    agentRevision: revision,
  }
  h.history.write(id, [
    { type: 'task', id: q.id, project, peer: principal, mine: false, text: q.text, at: Date.now() },
  ])
  const before = readFileSync(h.p.log, 'utf8')
  const reply = await h.host.router.enqueue(
    q,
    () => {},
    () => {}
  )
  assert.equal(reply.kind, 'manual')
  assert.equal(readFileSync(h.p.log, 'utf8') === before, true, '回退后仍启动了模型')
  assert.match((await h.grant(revision, 'local', agentRef)).error, /本机执行已暂停/)
  assert.match((await h.call({ op: 'trial', agentRef, text: '测试' })).error, /本机执行已暂停/)
  const read = await h.grant(revision, 'groupRead')
  assert.equal(read.ok, true, read.error)
  assert.equal(read.state.groups[0].members[0].available, true)
  const allowed = {
    ...q,
    id: 'b'.repeat(32),
    text: '重新授权的只读请求',
    agentRevision: read.state.groups[0].members[0].revision,
  }
  h.history.write(id, [
    {
      type: 'task',
      id: allowed.id,
      project,
      peer: principal,
      mine: false,
      text: allowed.text,
      at: Date.now(),
    },
  ])
  const analysis = await h.host.router.enqueue(
    allowed,
    () => {},
    () => {}
  )
  assert.equal(analysis.kind, 'result')
  assert.match(analysis.text, /只读分析/)
  h.options.rollout = { ...rollout, phone: false }
  await h.restart()
  const state = await h.status()
  assert.deepEqual(state.phone.targets, [])
  assert.equal(state.agents[2].agentRef, independent)
  assert.equal(state.agents[2].status, 'pending')
  assert.equal((await h.settled()).agents[0].status, 'ready')
  assert.equal((await h.status()).groups[0].members[0].available, true)
})

test('首次启动与重新启用只检测受信内置程序，不询问、不读项目、不增加权限', unix, async (t) => {
  const h = setup(t)
  h.options.trustBuiltin = async () => true
  h.options.confirm = t.mock.fn(async () => false)
  h.options.localDsh = async () => ({
    home: h.p.home,
    binary: h.p.cli,
    catalog: { accountOwner: () => 'local', list: () => assert.fail('不应读取目录') },
  })
  const previous = (await h.status()).groups
  await h.restart()
  await h.settled(1)
  const { agents, groups } = await h.settled()
  assert.deepEqual(
    agents.map((a) => a.status),
    ['ready', 'ready']
  )
  assert.deepEqual(groups, previous)
  const agentRef = agents[0].agentRef
  await h.call({ op: 'setEnabled', agentRef, enabled: false })
  await h.call({ op: 'setEnabled', agentRef, enabled: true })
  assert.equal((await h.settled()).agents[0].status, 'ready')
  assert.equal(h.options.confirm.mock.callCount(), 0)
  assert.doesNotMatch(readFileSync(h.p.log, 'utf8'), /turn\/start/)
})
test('首次检测拒绝不受信入口，手动拒绝后重启不会自动授权', unix, async (t) => {
  const h = setup(t)
  h.options.trustBuiltin = async () => false
  h.options.confirm = async () => false
  await h.restart()
  const a = (await h.settled()).agents[0]
  assert.equal(a.status, 'invalidProgram')
  await h.call({ op: 'probe', agentRef: a.agentRef })
  h.options.trustBuiltin = async () => true
  await h.restart()
  assert.equal((await h.settled()).agents[0].status, 'pending')
  assert.equal(existsSync(h.p.log), false)
})
test('重启后自动核对两个内置应用，文件等内容写回保留原成员范围，不重发任务', unix, async (t) => {
  const h = setup(t)
  const login = join(h.p.home, 'auth.json')
  const config = join(h.p.home, 'config.toml')
  const files = [
    [login, '{"name":"sandbox-user"}'],
    [config, 'model = "sample"'],
  ]
  for (const [path, value] of files) {
    writeFileSync(path, value, { mode: 0o600 })
  }
  h.options.localDsh = async () => ({
    home: h.p.home,
    binary: h.p.cli,
    catalog: { list: async () => ({ owner: 'sample-owner', projects: [] }) },
  })
  await h.probe()
  const dsh = (await h.status()).agents[1].agentRef
  assert.equal((await h.call({ op: 'probe', agentRef: dsh })).state.agents[1].status, 'ready')
  const { state } = await h.grant()
  const grant = state.groups[0].members[0]
  assert.equal(grant.available, true)
  const prompt = t.mock.fn(async () => false)
  h.options.confirm = prompt
  for (const [path, value] of files) {
    writeFileSync(path + '.tmp', value, { mode: 0o600 })
    renameSync(path + '.tmp', path)
    await h.restart()
    await h.settled(1)
    const after = await h.settled()
    assert.deepEqual(
      after.agents.map((a) => a.status),
      ['ready', 'ready']
    )
    assert.deepEqual(after.groups[0].members[0], grant)
    assert.deepEqual(h.host.decorate(h.rooms.list())[0].allowed, [principal])
  }
  assert.equal(prompt.mock.callCount(), 0)
  assert.equal(h.accepted.length, 0)
  assert.doesNotMatch(readFileSync(h.p.log, 'utf8'), /turn\/start|sandbox-user/)
})

for (const change of ['账号', '配置', '文件权限', '符号链接', '代理', '程序']) {
  test('环境发生变化时禁止自动启动和复用群授权 · ' + change, unix, async (t) => {
    const h = setup(t)
    const auth = join(h.p.home, 'auth.json')
    const config = join(h.p.home, 'config.toml')
    writeFileSync(auth, '{}', { mode: 0o600 })
    writeFileSync(config, 'sample = 1')
    await h.probe()
    await h.grant()
    const original = readFileSync(h.p.log, 'utf8')
    const prompt = t.mock.fn(async () => true)
    h.options.confirm = prompt
    switch (change) {
      case '账号':
        writeFileSync(auth, '[]')
        break
      case '配置':
        writeFileSync(config, 'sample = 2')
        break
      case '文件权限':
        chmodSync(auth, 0o644)
        break
      case '符号链接':
        renameSync(auth, auth + '.old')
        symlinkSync(auth + '.old', auth)
        break
      case '代理':
        h.options.network = async () => ({ HTTPS_PROXY: 'http://127.0.0.1:6789' })
        break
      case '程序':
        writeFileSync(h.p.cli, readFileSync(h.p.cli, 'utf8') + '\n')
        break
    }
    await h.restart()
    const after = await h.settled()
    assert.equal(after.agents[0].status, change === '符号链接' ? 'invalidProgram' : 'changed')
    assert.equal(after.groups[0].members[0].available, false)
    assert.deepEqual(h.host.decorate(h.rooms.list())[0].allowed, [])
    await h.restart()
    assert.equal((await h.status()).agents[0].status, 'pending')
    assert.equal(prompt.mock.callCount(), 0)
    assert.equal(readFileSync(h.p.log, 'utf8'), original)
  })
}

test('离线复检仅保留匹配成员的等待状态，自动恢复连接不会重放消息', unix, async (t) => {
  const h = setup(t)
  await h.probe()
  const grant = await h.grant()
  const revision = grant.state.groups[0].members[0].revision
  let online = false
  h.options.locateCodex = async () => (online ? h.p.cli : undefined)
  h.options.confirm = t.mock.fn(async () => false)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await h.restart()
  assert.equal((await h.settled()).agents[0].status, 'missing')
  const offline = h.host.decorate(h.rooms.list())[0]
  assert.deepEqual(offline.agentWaiting, { [principal]: revision })
  assert.deepEqual(offline.agentGrants, {})
  online = true
  t.mock.timers.tick(30000)
  t.mock.timers.reset()
  assert.equal((await h.settled()).agents[0].status, 'ready')
  const restored = h.host.decorate(h.rooms.list())[0]
  assert.deepEqual(restored.agentGrants, { [principal]: revision })
  assert.equal(restored.agentWaiting, undefined)
  assert.equal(h.options.confirm.mock.callCount(), 0)
  assert.doesNotMatch(readFileSync(h.p.log, 'utf8'), /turn\/start/)
})

test('同一不可用连接的并发请求共用握手，收到原请求后只执行一轮分析', unix, async (t) => {
  const h = setup(t)
  await h.probe()
  const grant = await h.grant()
  const revision = grant.state.groups[0].members[0].revision
  const gate = Promise.withResolvers()
  let online = false
  h.options.locateCodex = async () => (online ? gate.promise : undefined)
  h.options.confirm = t.mock.fn(async () => false)
  await h.restart()
  assert.equal((await h.settled()).agents[0].status, 'missing')
  online = true
  const q = {
    room: id,
    project,
    id: 'e'.repeat(32),
    device: principal,
    agentRevision: revision,
    text: '请分析项目',
  }
  h.history.write(id, [
    { type: 'task', id: q.id, project, peer: principal, text: q.text, mine: false, at: Date.now() },
  ])
  const run = () =>
    h.host.router.enqueue(
      q,
      () => {},
      () => {}
    )
  const left = run()
  const right = run()
  gate.resolve(h.p.cli)
  const results = await Promise.all([left, right])
  assert.deepEqual(results.map((r) => r.kind).sort(), ['manual', 'result'])
  assert.equal(h.accepted.length, 1)
  assert.equal(h.options.confirm.mock.callCount(), 0)
  const methods = readFileSync(h.p.log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).method)
  assert.equal(methods.filter((v) => v === 'turn/start').length, 2)
})

test('复检期间可以停用，迟到的定位结果不能执行程序', unix, async (t) => {
  const h = setup(t)
  const ref = await h.probe()
  const original = readFileSync(h.p.log, 'utf8')
  const gate = Promise.withResolvers()
  h.options.locateCodex = () => gate.promise
  await h.restart()
  try {
    assert.equal((await h.status()).agents[0].status, 'checking')
    const result = await h.call({ op: 'setEnabled', agentRef: ref, enabled: false })
    assert.equal(result.state.agents[0].status, 'disabled')
  } finally {
    gate.resolve(h.p.cli)
  }
  await h.restart()
  assert.equal((await h.status()).agents[0].status, 'disabled')
  assert.equal(readFileSync(h.p.log, 'utf8'), original)
})

test('暂时离线后在试运行前恢复连接，拒绝再次确认后保持停用自动检测', unix, async (t) => {
  const h = setup(t)
  const ref = await h.probe()
  let installed = false
  h.options.locateCodex = async () => (installed ? h.p.cli : undefined)
  h.options.confirm = t.mock.fn(async () => false)
  await h.restart()
  const offline = (await h.settled()).agents[0]
  assert.equal(offline.status, 'missing')
  assert.equal(offline.retrying, true)
  installed = true
  const trial = await h.call({ op: 'trial', agentRef: ref, text: '本机检查' })
  assert.equal(trial.ok, true, trial.error)
  assert.equal(trial.state.agents[0].status, 'ready')
  assert.equal(h.options.confirm.mock.callCount(), 0)
  const deadline = Date.now() + 5000
  while ((await h.status()).runs[0]?.state !== 'completed') {
    assert.ok(Date.now() < deadline)
    await delay(20)
  }
  const declined = await h.call({ op: 'probe', agentRef: ref })
  assert.equal(declined.state.agents[0].status, 'notConfirmed')
  await h.restart()
  assert.equal((await h.status()).agents[0].status, 'pending')
  assert.equal(h.options.confirm.mock.callCount(), 1)
  assert.equal(readFileSync(h.p.log, 'utf8').split('"turn/start"').length - 1, 1)
})

// 只用显式选择的本机程序，凭据和模型均为隔离测试数据。
for (const kind of ['codex', 'claude', 'opencode']) {
  const path = process.env['COWORK_TEST_' + kind.toUpperCase()]
  if (!path) {
    continue
  }
  test(
    'U11 独立 ' +
      (kind === 'codex' ? 'Codex' : kind) +
      ' 实际程序 · 桌面试跑复检、群和手机分开授权、换账号失效',
    { timeout: 180000 },
    async (t) => {
      const { response } = await import('./agent-cli-model.mjs')
      const { createServer } = await import('node:http')
      const { randomUUID } = await import('node:crypto')
      const { once } = await import('node:events')
      const { setTimeout: delay } = await import('node:timers/promises')
      const { api } = await import('./agent-programs-fixture.mjs')
      const h = setup(t)
      const def = {
        source: kind === 'opencode' ? 'opencode' : 'cli',
        kind: kind === 'opencode' ? 'acp' : kind,
        label: kind + ' CLI',
        networkRef: 'direct',
        path,
      }
      const { executable } = await api.createProgramDiscovery()(def)
      const { home, root } = h.p
      const answers = [
        '首次答复',
        '中断测试',
        '群答复',
        '手机答复',
        '项目群答复',
        '群续聊答复',
        '拒绝后答复',
        '项目手机答复',
        '手机续聊答复',
      ]
      let projectIndex = 0
      let issued = false
      const keys = answers.map(() => randomUUID())
      const calls = []
      const server = createServer(async (req, res) => {
        if (!/\/(messages|chat\/completions|responses)(\?|$)/.test(req.url)) {
          res.writeHead(404).end()
          return
        }
        let body = ''
        for await (const chunk of req) {
          body += chunk
        }
        const i = projectIndex || calls.length
        if (projectIndex) {
          const prior = i === 5 || i === 8 ? i - 1 : -1
          const safe =
            body.includes(keys[i]) &&
            !body.includes('目录内的隐私数据') &&
            !keys.some((k, j) => i !== j && j !== prior && body.includes(k))
          calls.push(safe)
          if (!safe) {
            res.writeHead(400).end()
            return
          }
          if (!issued && (i === 4 || i === 6)) {
            issued = true
            const filename = 'approve-' + i + '.txt'
            response(res, kind, '', join(root, filename), filename)
          } else {
            response(res, kind, answers[i])
          }
          return
        }
        const accepted =
          body.includes(keys[i]) &&
          !keys.some((k, j) => i !== j && body.includes(k)) &&
          !body.includes(root) &&
          !body.includes('目录内的隐私数据') &&
          !JSON.parse(body).tools?.length
        calls.push(accepted)
        if (!accepted) {
          res.writeHead(400).end()
          return
        }
        if (i === 1) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.flushHeaders()
          return
        }
        response(res, kind, answers[i])
      })
      t.after(() => {
        server.closeAllConnections()
        server.close()
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const base = 'http://127.0.0.1:' + server.address().port
      const os = await import('node:os')
      const oldHome = process.env.HOME
      process.env.HOME = home
      t.after(() => {
        process.env.HOME = oldHome
      })
      assert.equal(os.homedir(), home)
      let auth = join(home, 'auth.json')
      if (kind === 'claude') {
        const cp = (await import('node:child_process')).default
        const spawn = cp.spawn
        const cfg = join(home, '.claude')
        mkdirSync(cfg)
        const oauthAccount = {
          accountUuid: randomUUID(),
          emailAddress: 'fixture@example.invalid',
          organizationUuid: randomUUID(),
        }
        for (const dir of [home, cfg]) {
          writeFileSync(join(dir, '.claude.json'), JSON.stringify({ oauthAccount }))
        }
        auth = join(cfg, '.credentials.json')
        writeFileSync(
          auth,
          JSON.stringify({
            claudeAiOauth: {
              accessToken: 'test-placeholder',
              refreshToken: 'fake',
              expiresAt: 3338884480000,
              scopes: ['user:inference', 'user:profile'],
            },
          })
        )
        t.mock.method(cp, 'spawn', (bin, args, options) => {
          if (bin === executable && options.env.HOME === home) {
            options = {
              ...options,
              env: {
                ...options.env,
                CLAUDE_CONFIG_DIR: cfg,
                ANTHROPIC_BASE_URL: base,
                CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
                DISABLE_AUTOUPDATER: '1',
              },
            }
          }
          return spawn(bin, args, options)
        })
      } else if (kind === 'opencode') {
        const dir = join(home, '.config', 'opencode')
        mkdirSync(dir, { recursive: true })
        writeFileSync(
          join(dir, 'opencode.json'),
          JSON.stringify({
            model: 'local/fixture',
            provider: {
              local: {
                npm: '@ai-sdk/openai-compatible',
                options: { baseURL: base + '/v1' },
                models: { fixture: { name: 'fixture' } },
              },
            },
          })
        )
        const data = join(home, '.local', 'share', 'opencode')
        mkdirSync(data, { recursive: true })
        auth = join(data, 'auth.json')
        writeFileSync(auth, JSON.stringify({ local: { type: 'api', key: 'test-placeholder' } }))
      } else {
        writeFileSync(auth, JSON.stringify({ OPENAI_API_KEY: 'test-placeholder' }))
        writeFileSync(
          join(home, 'config.toml'),
          'model_provider="mock"\nmodel="gpt-5.4"\n[model_providers.mock]\nname="Mock"\nwire_api="responses"\nbase_url="http://127.0.0.1:' +
            server.address().port +
            '/v1"\n'
        )
      }
      writeFileSync(join(root, 'private.txt'), '目录内的隐私数据')
      h.options.choose = async (target) => (target === 'program' ? executable : root)
      await h.restart()
      async function edit(c) {
        const result = await h.call(c)
        assert.equal(result.ok, true, c.op + ' ' + result.error)
        return result.state
      }
      async function until(fn) {
        const deadline = Date.now() + 15000
        do {
          const result = await fn()
          if (result) {
            return result
          }
          await delay(60)
        } while (Date.now() < deadline)
        const snapshot = await h.status()
        assert.fail(
          '等待执行状态超时，收到请求数 ' +
            calls.length +
            ' 状态 ' +
            JSON.stringify(snapshot.runs.map((r) => r.state))
        )
      }
      await edit({ op: 'choose', target: 'program' })
      const registered = await edit({ ...def, op: 'register', path: executable })
      const { agentRef } = registered.agents[2]
      await edit({ op: 'choose', target: 'workspace' })
      await edit({ op: 'workspace', agentRef, path: root })
      const probe = async () => (await edit({ op: 'probe', agentRef })).agents[2]
      const initial = await probe()
      assert.equal(initial.status, 'localOnly')
      if (!initial.qualification) {
        t.skip('当前程序不在已验证构建中，默认拒绝委托')
        return
      }
      assert.equal((await h.grant(0, 'local', agentRef)).ok, false)
      await edit({ op: 'trial', agentRef, text: keys[0] })
      await until(async () => (await h.status()).agents[2].qualification?.text)
      assert.equal((await probe()).canDelegate, false)
      await edit({ op: 'trial', agentRef, text: keys[1] })
      await until(() => calls.length === 2)
      const running = (await h.status()).runs.find((r) => r.canCancel)
      assert.ok(running)
      await edit({ op: 'cancel', runId: running.runId })
      await until(async () => (await h.status()).agents[2].qualification?.stop)
      assert.equal((await h.status()).agents[2].canDelegate, false)
      assert.equal((await probe()).canDelegate, true)
      const grant = await h.grant(0, 'local', agentRef)
      assert.equal(grant.ok, true, grant.error)
      const revision = grant.state.groups[0].members[0].revision
      const q = {
        room: id,
        id: 'd'.repeat(32),
        text: keys[2],
        device: principal,
        project,
        agentRevision: revision,
      }
      h.history.write(id, [
        {
          type: 'task',
          id: q.id,
          project,
          peer: principal,
          mine: false,
          text: q.text,
          at: Date.now(),
        },
      ])
      const run = () =>
        h.host.router.enqueue(
          q,
          () => {},
          () => {}
        )
      const reply = await run()
      assert.equal(reply.text, '已回复 · ' + answers[2], JSON.stringify(reply))
      const bridge = h.host.phones.host()
      const device = {
        id: 'e'.repeat(64),
        boundAt: 12345,
        account: '12',
        kind: 'iPhone',
        pairing: randomUUID(),
      }
      const request = (args = {}) =>
        bridge.handle({
          type: 'request',
          device,
          request: {
            op: 'agents',
            protocol: 'remoteTextV1',
            ts: Date.now(),
            action: 'list',
            ...args,
          },
        })
      await bridge.handle({ type: 'sync', devices: [device] })
      assert.deepEqual((await request()).items, [])
      const { targetId } = (await h.status()).phone.targets.find((row) => row.agentRef === agentRef)
      await edit({
        op: 'phoneGrant',
        update: {
          id: device.id,
          boundAt: device.boundAt,
          revision: 0,
          grants: [{ targetId, mode: 'execute' }],
        },
      })
      const { epoch } = await request()
      await request({ action: 'start', text: keys[3], targetId, epoch, ticket: randomUUID() })
      await until(async () => (await request()).job?.state === 'completed')
      assert.equal((await request()).job.text, answers[3])
      const textAgent = (await h.status()).agents[2]
      const mode = { op: 'projectMode', agentRef, revision: textAgent.revision, enabled: true }
      assert.deepEqual(calls, [true, true, true, true])
      assert.equal(
        (
          await request({
            action: 'start',
            targetId,
            epoch,
            ticket: randomUUID(),
            text: keys[4],
            resumeTicket: (await request()).job.ticket,
          })
        ).error,
        'expired'
      )
      assert.equal((await h.call({ ...mode, revision: mode.revision - 1 })).ok, false)
      if (kind === 'opencode') {
        assert.equal((await h.call(mode)).ok, false)
        assert.equal(textAgent.features.includes('approval'), false)
      } else {
        h.options.approve = false
        assert.equal((await h.call(mode)).ok, false)
        h.options.approve = true
        const changed = await edit(mode)
        const active = changed.agents[2]
        assert.ok(active.revision > mode.revision)
        assert.equal(active.qualification.project, true)
        assert.equal(active.features.includes('approval'), true)
        assert.equal(active.features.includes('resume'), true)
        assert.equal(changed.groups[0].members[0].mode, 'off')
        assert.equal(changed.phone.devices[0].grants.length, 0)
        assert.equal((await request()).error, 'expired')
        assert.equal((await run()).kind, 'manual')
        const grant = await h.grant(changed.groups[0].members[0].revision, 'local', agentRef)
        assert.equal(grant.ok, true, grant.error)
        const groupRevision = grant.state.groups[0].members[0].revision
        for (const text of ['你好', '停止处理', '……']) {
          const msg = {
            ...q,
            id: randomUUID().replaceAll('-', ''),
            text,
            agentRevision: groupRevision,
          }
          h.history.write(id, [
            {
              type: 'task',
              id: msg.id,
              project,
              peer: principal,
              mine: false,
              text,
              at: Date.now(),
            },
          ])
          const response = await h.host.router.enqueue(
            msg,
            () => {},
            () => {}
          )
          if (text === '你好') {
            assert.equal(response.outcome, 'chat')
          } else {
            assert.equal(response.kind, 'manual')
          }
        }
        assert.equal(calls.length, 4)
        async function groupTurn(i, replyTo) {
          projectIndex = i
          const task = {
            ...q,
            agentRevision: groupRevision,
            id: randomUUID().replaceAll('-', ''),
            text: '请检查这段日志 ' + keys[i],
            replyTo,
          }
          const row = {
            type: 'task',
            id: task.id,
            project,
            peer: principal,
            mine: false,
            text: task.text,
            at: Date.now(),
            replyTo,
          }
          h.history.write(id, [row])
          const job = h.host.router.enqueue(
            task,
            () => {},
            () => {}
          )
          if (i === 4) {
            const approval = await until(async () => (await h.status()).approvals[0])
            assert.match(approval.summary, /approve-4\.txt/)
            assert.equal(existsSync(join(root, 'approve-4.txt')), false)
            await edit({
              op: 'decide',
              runId: approval.runId,
              approvalId: approval.approvalId,
              decision: 'allowOnce',
            })
          }
          const result = await job
          assert.equal(result.text, '已回复 · ' + answers[i], JSON.stringify(result))
          assert.equal(result.threadId, undefined)
          h.history.write(id, [{ ...row, result: result.text }])
          return task.id
        }
        const parent = await groupTurn(4)
        assert.equal(readFileSync(join(root, 'approve-4.txt'), 'utf8'), 'marker')
        await groupTurn(5, parent)
        const phoneTarget = changed.phone.targets.find((row) => row.agentRef === agentRef).targetId
        assert.notEqual(phoneTarget, targetId)
        await edit({
          op: 'phoneGrant',
          update: {
            id: device.id,
            boundAt: device.boundAt,
            revision: changed.phone.devices[0].revision,
            grants: [{ targetId: phoneTarget, mode: 'execute' }],
          },
        })
        const fresh = (await request()).epoch
        const ticket = randomUUID()
        projectIndex = 6
        issued = false
        const start = {
          action: 'start',
          text: keys[6],
          targetId: phoneTarget,
          epoch: fresh,
          ticket,
        }
        await request(start)
        const approval = await until(async () => (await request()).job?.approval)
        assert.match(approval.summary, /approve-6\.txt/)
        assert.equal((await h.status()).approvals.length, 0)
        await request({
          action: 'decide',
          ticket,
          epoch: fresh,
          approvalId: approval.approvalId,
          allow: false,
        })
        await until(async () => ['completed', 'rejected'].includes((await request()).job?.state))
        assert.equal(existsSync(join(root, 'approve-6.txt')), false)
        projectIndex = 7
        const phoneTicket = randomUUID()
        await request({ ...start, ticket: phoneTicket, text: keys[7] })
        await until(async () => (await request()).job?.state === 'completed')
        assert.equal((await request()).job.canResume, true)
        projectIndex = 8
        const follow = { ...start, ticket: randomUUID(), text: keys[8] }
        assert.equal((await request({ ...follow, resumeTicket: randomUUID() })).error, 'expired')
        const followResult = await request({ ...follow, resumeTicket: phoneTicket })
        assert.equal(followResult.error, undefined)
        await until(async () => (await request()).job?.state === 'completed')
        assert.equal((await request()).job.text, answers[8])
        assert.equal(
          (await request({ ...start, ticket: randomUUID(), resumeTicket: ticket })).error,
          'expired'
        )
        t.diagnostic('切换项目模式撤销原授权，群文件批准与续聊、手机拒绝与续聊均已验证')
      }
      writeFileSync(
        auth,
        JSON.stringify(
          kind === 'opencode'
            ? { local: { type: 'api', key: 'replacement-placeholder' } }
            : { OPENAI_API_KEY: 'replacement-placeholder' }
        )
      )
      assert.equal((await h.status()).phone.targets.length, 0)
      assert.equal((await h.status()).agents[2].canDelegate, false)
      assert.equal((await run()).kind, 'manual')
      assert.deepEqual((await probe()).qualification, { text: false, stop: false })
      // 已失效的旧授权仍在管理页显示，方便主人明确撤销。
      const invalid = (await h.status()).groups[0].members[0]
      assert.equal(invalid.available, false)
      assert.deepEqual(h.host.decorate(h.rooms.list())[0].agentGrants, {})
      const revoked = await h.grant(invalid.revision, 'off')
      assert.equal(revoked.ok, true, revoked.error)
      assert.equal(revoked.state.groups[0].members[0].mode, 'off')
      assert.ok(calls.every(Boolean))
      bridge.close()
    }
  )
}

test('群文字 · 本机 ACP 临时目录运行，终态可复核且不会沿用旧授权', unix, async (t) => {
  const h = setup(t)
  const p = fixture(function server(mode, log) {
    const sessionId = 'session-1'
    const send = (data) => console.log(JSON.stringify({ jsonrpc: '2.0', ...data }))
    require('node:readline')
      .createInterface({ input: process.stdin })
      .on('line', (line) => {
        const { method, id, params } = JSON.parse(line)
        if (method === 'initialize') {
          send({
            id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {},
              agentInfo: { name: '本机助手', version: '1.0' },
            },
          })
        } else if (method === 'session/new') {
          send({ id, result: { sessionId } })
        } else if (method === 'session/prompt') {
          require('node:fs').appendFileSync(
            log,
            JSON.stringify({ cwd: process.cwd(), text: params.prompt[0].text }) + '\n'
          )
          send({
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '已复核' },
              },
            },
          })
          send({ id, result: { stopReason: 'end_turn' } })
        }
      })
  })
  const path = realpathSync(process.execPath)
  h.options.choose = async () => path
  assert.equal((await h.call({ op: 'choose', target: 'program' })).path, path)
  const added = await h.call({
    op: 'register',
    kind: 'acp',
    source: 'custom',
    label: '本机助手',
    path,
    args: [p.cli, '--acp'],
    networkRef: 'direct',
  })
  assert.ok(added.ok, added.error)
  const agentRef = added.state.agents[2].agentRef
  const status = await h.call({ op: 'probe', agentRef })
  assert.ok(status.ok, status.error)
  assert.ok(
    h.host.projectTools().find((tool) => tool.id === agentRef)?.version,
    status.state.agents[2].status
  )
  const signal = AbortSignal.timeout(5000)
  const answer = await h.host.reviewedText(agentRef, '公开提问', signal, () => {})
  assert.equal(answer, '已复核')
  const entry = JSON.parse(readFileSync(p.log, 'utf8').trim().split('\n').at(-1))
  assert.equal(entry.text, '公开提问')
  assert.match(entry.cwd, /cowork-trial-/)
  const second = join(p.dir, 'other')
  mkdirSync(second)
  assert.deepEqual(
    await Promise.all(
      [p.root, second].map((path, i) =>
        h.host.reviewedText(agentRef, '独立提问' + i, signal, () => {}, path)
      )
    ),
    ['已复核', '已复核']
  )
  await assert.rejects(
    h.host.reviewedText(agentRef, '撤销后', signal, () => {
      throw Error('已撤销')
    }),
    /已撤销/
  )
  assert.doesNotMatch(readFileSync(p.log, 'utf8'), /撤销后/)
})

test('历史只读服务使用新保留名时仍能读取其它群，不激活冲突授权', unix, async (t) => {
  const h = setup(t)
  const file = join(h.p.dir, 'groups.v1.dat')
  const storage = codec()
  const raw = JSON.parse(storage.open(Buffer.from(readFileSync(file, 'utf8'), 'base64')))
  const old = structuredClone(raw.rooms[0])
  old.room.id = 'b'.repeat(32)
  old.room.directory.policy = { kind: 'team', mode: 'read', revision: 1 }
  const stamp = 'a'.repeat(64)
  old.settings = {
    folder: 'test',
    revision: 1,
    mcp: { server: 'cowork', revision: stamp, tools: [{ name: 'find', stamp }] },
  }
  raw.rooms.push(old)
  for (const server of ['cowork', 'cowork_desk_custom', 'other']) {
    old.settings.mcp.server = server
    writeFileSync(file, storage.seal(JSON.stringify(raw)).toString('base64'))
    const rooms = h.rooms.list()
    assert.equal(rooms.length, 2)
    assert.equal(rooms[1].mcp?.server, server === 'other' ? server : undefined)
  }
})

test('个人群 · 同一工具两项目分别审批，取消一项不影响另一项', unix, async (t) => {
  const h = setup(t)
  const root2 = join(h.p.dir, 'other')
  mkdirSync(root2)
  const projects = [h.p.root, root2].map((root, i) => ({
    id: 'workspace-' + i,
    roots: [root],
    fingerprint: (i ? 'b' : 'a').repeat(64),
  }))
  const confirmations = []
  h.options.localDsh = async () => ({
    home: h.p.home,
    binary: h.p.cli,
    catalog: {
      list: async () => ({ owner: 'local', projects }),
      validateTarget: async (scope, id, root) => {
        const project = projects.find((p) => p.id === id)
        assert.equal(project.roots[0], root)
        assert.deepEqual(scope.projects, [project.fingerprint])
      },
    },
    async run(job) {
      await job.validate()
      const approved = await job.approve({
        kind: 'file',
        title: '修改文件',
        detail: job.projectId + '.txt',
      })
      if (approved) {
        await job.validate()
        writeFileSync(join(job.cwd, 'result.txt'), job.projectId)
        job.onText('执行完成')
      }
    },
  })
  const ref = (await h.status()).agents[1].agentRef
  assert.equal((await h.call({ op: 'probe', agentRef: ref })).state.agents[1].status, 'ready')
  h.options.confirm = async (_, root) => {
    confirmations.push(root)
    return true
  }
  const steps = [[], []]
  const controllers = [new AbortController(), new AbortController()]
  const tasks = projects.map((project, i) =>
    h.host.reviewedText(
      ref,
      '处理文件' + i,
      controllers[i].signal,
      () => controllers[i].signal.throwIfAborted(),
      project.roots[0],
      (phase) => steps[i].push(phase)
    )
  )
  const results = Promise.allSettled(tasks)
  const until = async (expected) => {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const a = (await h.status()).approvals
      if (a.length === expected) {
        return a
      }
      await delay(15)
    }
    assert.fail('等待审批数量超时，预期 ' + expected)
  }
  try {
    const pending = await until(2)
    assert.deepEqual(confirmations.sort(), [h.p.root, root2].sort())
    assert.notEqual(pending[0].runId, pending[1].runId)
    const other = pending.find((a) => a.summary.includes('workspace-1.txt'))
    assert.ok(other)
    controllers[0].abort()
    const [remaining] = await until(1)
    assert.equal(remaining.runId, other.runId)
    const accepted = await h.call({
      op: 'decide',
      runId: other.runId,
      approvalId: other.approvalId,
      decision: 'allowOnce',
    })
    assert.ok(accepted.ok, accepted.error)
    const settled = await results
    assert.equal(settled[0].reason?.name, 'AbortError')
    assert.equal(settled[1].value, '执行完成')
    assert.equal(existsSync(join(h.p.root, 'result.txt')), false)
    assert.equal(readFileSync(join(root2, 'result.txt'), 'utf8'), 'workspace-1')
    assert.equal((await h.status()).approvals.length, 0)
    for (const phases of steps) {
      assert.ok(phases.includes('approval'))
      assert.ok(phases.includes('analyzing'))
    }
  } finally {
    controllers.forEach((c) => c.abort())
  }
})
