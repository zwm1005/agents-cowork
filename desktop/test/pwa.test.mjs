import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createECDH,
  createHmac,
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const bundle = await build({
  stdin: {
    contents:
      "export * from './src/pwa/link';export * from './src/pwa/remote';export {reference} from './src/mobile/catalog';export {phoneList,phoneDecision,adminMessageLimit} from './src/pwa/management'",
    resolveDir: process.cwd(),
  },
  write: false,
  platform: 'node',
  format: 'cjs',
  bundle: true,
})
const mod = { exports: {} }
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(
  mod,
  mod.exports,
  createRequire(import.meta.url)
)
const { Link, newKeys, RemoteTasks, reference } = mod.exports
const project = '1'.repeat(64),
  thread = '2'.repeat(64)

function fixture(run, dsh, dshOnly = false) {
  let state = {
    scope: dshOnly
      ? { owner: '', projects: [] }
      : { owner: 'owner', projects: [run ? project : 'p', '0'.repeat(64)] },
    devices: [],
    ...newKeys(),
  }
  const catalog = {
    async list() {
      return {
        owner: 'owner',
        projects: [
          { id: 'prj', name: '产品', roots: ['/test'], fingerprint: run ? project : 'p' },
          { fingerprint: 'added' },
        ],
      }
    },
    async executionTarget(scope, secret, p, t) {
      assert.deepEqual(scope.projects, [project])
      assert.equal(p, reference(secret, 'prj'))
      if (t) {
        assert.equal(t, reference(secret, 'prj', 'real-thread'))
      }
      return { cwd: '/test', projectId: 'prj', threadId: t ? 'real-thread' : undefined }
    },
    async validateTarget() {},
    async snapshot(scope) {
      return { projects: scope.projects, threads: [] }
    },
    async history(scope, key, p, t, cursor) {
      return { turns: [{ id: cursor ? 'older' : 'latest' }], next: cursor ? null : 'hidden' }
    },
  }
  const link = new Link(
    state,
    (next) => {
      state = next
    },
    catalog,
    run ? new RemoteTasks(catalog, run, '/codex', '/home', dsh) : undefined,
    dsh?.catalog
  )
  function client(account = '101') {
    const ecdh = createECDH('prime256v1')
    const key = ecdh.generateKeys('base64')
    const info = ['cowork/1', account, key, link.publicKey].join('|')
    const aes = Buffer.from(
      hkdfSync('sha256', ecdh.computeSecret(link.publicKey, 'base64'), Buffer.alloc(32), info, 32)
    )
    return function packet(op, fields = {}) {
      const iv = randomBytes(12)
      const enc = createCipheriv('aes-256-gcm', aes, iv)
      enc.setAAD(Buffer.from('request'))
      const box = Buffer.concat([
        enc.update(JSON.stringify({ ts: Date.now(), op, ...fields })),
        enc.final(),
        enc.getAuthTag(),
      ]).toString('base64')
      const wire = { key, iv: iv.toString('base64'), box }
      return async function deliver(asAccount = account, badTag = false, execute = !!run) {
        const body = Buffer.from(
          JSON.stringify({ wire, account: asAccount, execute: execute || undefined })
        )
        const tag = createHmac('sha256', Buffer.from(state.gateway, 'base64'))
          .update(body)
          .digest('hex')
        const result = await link.receive(body, badTag ? '' : tag)
        const data = Buffer.from(result.box, 'base64')
        const dec = createDecipheriv('aes-256-gcm', aes, Buffer.from(result.iv, 'base64'))
        dec.setAAD(Buffer.from('reply|' + wire.iv))
        dec.setAuthTag(data.subarray(-16))
        return JSON.parse(
          Buffer.concat([dec.update(data.subarray(0, -16)), dec.final()]).toString()
        )
      }
    }
  }
  const packet = client()
  const call = (op, params) => packet(op, params)()
  async function bind() {
    const { code } = await call('begin', { invite: link.invite().code })
    assert.equal(link.admin('approve', code).ok, true)
    assert.equal((await call('confirm', { code })).stage, 'bound')
  }
  return { link, packet, call, bind, catalog, client }
}

test('Mac 和手机都确认前无权读取，其他浏览器无法复用授权', async () => {
  const { link, call, client } = fixture()
  const invite = link.invite().code
  assert.match(invite, /^\d{8}$/)
  assert.equal(link.invite().code, invite)
  const { code } = await call('begin', { invite })
  assert.match(code, /^\d{8}$/)
  assert.notEqual(code, invite)
  assert.equal(link.registration().invite, null)
  assert.equal((await call('confirm', { code })).stage, 'pending')
  link.admin('approve', code)
  assert.equal((await call('snapshot')).stage, 'ready')
  assert.equal(
    (await call('confirm', { code: code === '00000000' ? '11111111' : '00000000' })).stage,
    'ready'
  )
  assert.equal((await call('confirm', { code })).stage, 'bound')
  assert.deepEqual(await client()('snapshot')(), { stage: 'new' })
  assert.deepEqual(await call('snapshot'), { projects: ['p'], threads: [], partial: true })
  assert.equal((await call('unlink')).stage, 'new')
  assert.equal((await call('snapshot')).stage, 'new')
})

test('拒绝重放、账号替换、过期报文、错误网关签名与未定义操作', async () => {
  const { packet } = fixture()
  const req = packet('status')
  await assert.rejects(req('102'))
  await assert.rejects(req('101', true))
  assert.equal((await req()).stage, 'new')
  await assert.rejects(req())
  await assert.rejects(packet('begin', { ts: 1 })())
  await assert.rejects(packet('send')())
})

test('分页引用限制设备和会话，Mac 账号变更后停止读取', async () => {
  const { bind, call, catalog } = fixture()
  await bind()
  const { next } = await call('history', { project, thread })
  assert.match(next, /^[a-f0-9]{64}$/)
  assert.equal((await call('history', { project, thread: project, cursor: next })).error, 'expired')
  assert.equal((await call('history', { project, thread, cursor: next })).turns[0].id, 'older')
  catalog.list = async () => ({ owner: 'another', projects: [] })
  assert.equal((await call('snapshot')).error, 'scope')
})

test('撤销生效后不返回正在读取的历史', async () => {
  const { link, call, bind, catalog } = fixture()
  await bind()
  catalog.history = async () => {
    link.admin('revoke', link.admin('list').devices[0].id)
    return { turns: ['private'], next: null }
  }
  assert.equal((await call('history', { project, thread })).stage, 'new')
})

test('桌面配对 · 核对请求身份和过期时间，撤回批准，防止误删后续绑定', async () => {
  const { link, call } = fixture()
  const info = () => link.admin('list')
  await call('begin', { invite: link.invite().code, kind: 'iPhone' })
  const { id, code, expires } = info().pending[0]
  const choice = { action: 'approve', id, code, expires }
  assert.equal(link.review({ ...choice, id: 'f'.repeat(64) }).ok, false)
  assert.equal(link.review({ ...choice, expires: expires - 1 }).ok, false)
  assert.throws(() => link.review({ ...choice, action: 'read' }))
  assert.equal((await call('confirm', { code })).stage, 'pending')
  assert.equal(link.review(choice).ok, true)
  assert.equal((await call('status')).stage, 'ready')
  assert.equal(link.review({ ...choice, action: 'deny' }).ok, true)
  assert.equal((await call('confirm', { code })).stage, 'new')
  await call('begin', { invite: link.invite().code, kind: 'Android' })
  const next = info().pending[0]
  assert.equal(
    link.review({ action: 'approve', id, code: next.code, expires: next.expires }).ok,
    true
  )
  assert.equal((await call('confirm', { code: next.code })).stage, 'bound')
  const device = info().devices[0]
  assert.equal(device.kind, 'Android')
  assert.equal(link.review({ action: 'revoke', id, boundAt: device.boundAt - 1 }).ok, false)
  assert.equal(link.review({ action: 'revoke', id, boundAt: device.boundAt }).ok, true)
  assert.equal((await call('snapshot')).stage, 'new')
})

const grant = (link, device, remote = [project]) =>
  link.review({
    action: 'remote',
    id: device.id,
    boundAt: device.boundAt,
    previous: device.remote || [],
    remote,
  })
const poll = async (call, state) => {
  for (let n = 0; n < 80; n++) {
    const status = await call('activity')
    if (status.job?.state === state) {
      return status.job
    }
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.fail('没有进入 ' + state)
}
const id = 'b'.repeat(32)
async function ready(run) {
  const f = fixture(run)
  await f.bind()
  const device = (await f.link.management()).devices[0]
  assert.equal((await grant(f.link, device)).ok, true)
  const { remote, epoch } = await f.call('activity')
  return { ...f, params: { epoch, id, project: remote[0], text: '请分析本次更改' } }
}

test('手机执行 · 双向绑定不授予执行权限，Mac 只允许指定设备和工作区，旧令牌不接受操作', async () => {
  const { link, call, packet, bind } = fixture(async () => assert.fail())
  await bind()
  const device = (await link.management()).devices[0]
  const status = await call('activity')
  assert.deepEqual(status.remote, [])
  const submit = { id, text: '检查工作区', project, epoch: status.epoch }
  assert.equal((await call('submit', submit)).error, 'denied')
  assert.equal((await grant(link, device, [thread])).ok, false)
  assert.equal((await grant(link, { ...device, boundAt: 0 + device.boundAt - 1 })).ok, false)
  assert.equal((await grant(link, device)).ok, true)
  assert.equal((await grant(link, device)).ok, false)
  const { control } = await call('snapshot')
  assert.equal(control.remote.length, 1)
  assert.notEqual(control.remote[0], project)
  assert.equal((await call('submit', { ...submit, project: control.remote[0] })).error, 'expired')
  assert.equal(
    (
      await packet('submit', { ...submit, epoch: control.epoch, project: control.remote[0] })(
        '101',
        false,
        false
      )
    ).error,
    'denied'
  )
  assert.equal((await call('submit', { ...submit, epoch: control.epoch })).error, 'denied')
  await assert.rejects(packet('submit', { ...submit, cwd: '/tmp' }))
  await assert.rejects(packet('submit', { ...submit, text: ' '.repeat(3) }))
  await assert.rejects(packet('submit', { ...submit, text: '测'.repeat(4001) }))
  await assert.rejects(packet('answer', { id, approval: id, accept: true, scope: 'session' }))
})

test('手机执行 · 重试幂等，一次性批准或拒绝，只返回本机生成的会话与轮次引用', async () => {
  let count = 0
  const decisions = []
  const { call, client, params, link } = await ready(async (input) => {
    count++
    assert.equal(input.cwd, '/test')
    assert.equal(input.threadId, count === 1 ? undefined : 'real-thread')
    await input.validate()
    input.onThread('real-thread')
    input.onTurn('real-turn')
    input.onText('收到')
    const accept = await input.approve({ kind: 'command', title: '执行命令', detail: 'pwd' })
    decisions.push(accept)
    input.onText(accept ? '完成 token=not-public' : '已拒绝')
  })
  const req = { ...params, text: '中'.repeat(4000) }
  const [a, b] = await Promise.all([call('submit', req), call('submit', req)])
  assert.equal(a.job.id, b.job.id)
  assert.equal((await call('submit', params)).error, 'conflict')
  assert.equal((await call('submit', { ...params, id: 'c'.repeat(32) })).error, 'busy')
  const job = await poll(call, 'approval')
  assert(!JSON.stringify(job).includes('real-'))
  assert.equal(job.turn.length, 64)
  assert.equal(job.approval.detail, 'pwd')
  const answer = { id, approval: job.approval.id, accept: true }
  const phone = client()
  const { code } = await phone('begin', { invite: link.invite().code })()
  link.admin('approve', code)
  await phone('confirm', { code })()
  const second = (await link.management()).devices[1]
  await grant(link, second)
  assert.equal((await phone('activity')()).job, undefined)
  assert.equal((await phone('answer', answer)()).error, 'expired')
  const other = await phone('activity')()
  assert.equal(
    (await phone('submit', { ...params, project: other.remote[0], epoch: other.epoch })()).error,
    'busy'
  )
  assert.equal((await call('answer', { ...answer, approval: id })).error, 'expired')
  await call('answer', answer)
  assert.equal((await call('answer', answer)).error, 'expired')
  const done = await poll(call, 'completed')
  assert(!done.output.includes('not-public'))
  assert.equal((await call('submit', req)).job.state, 'completed')
  assert.equal(count, 1)
  const next = { ...params, thread: job.thread, id: 'c'.repeat(32) }
  await call('submit', next)
  const again = await poll(call, 'approval')
  await call('answer', { id: next.id, approval: again.approval.id, accept: false })
  assert.equal((await poll(call, 'completed')).output, '已拒绝')
  assert.equal((await call('submit', req)).error, 'conflict')
  assert.deepEqual(decisions, [true, false])
})

test('手机执行 · 停止、撤权、解绑与账号改变会拒绝待审批并中断任务', async () => {
  for (const event of ['stop', 'revoke', 'unlink', 'account']) {
    let signal
    const answers = []
    const { params, call, link, catalog } = await ready(async (input) => {
      signal = input.signal
      input.onThread('target')
      answers.push(await input.approve({ kind: 'file', title: '修改', detail: 'README.md' }))
    })
    await call('submit', params)
    const job = await poll(call, 'approval')
    if (event === 'stop') {
      assert.equal((await call('stop', { id })).job.state, 'stopped')
    } else if (event === 'unlink') {
      await call('unlink')
      assert.equal((await call('activity')).stage, 'new')
    } else if (event === 'account') {
      catalog.list = async () => ({ owner: 'new-owner', projects: [] })
      assert.equal((await call('activity')).error, 'scope')
    } else {
      const dev = (await link.management()).devices[0]
      catalog.list = async () => {
        throw Error('offline')
      }
      assert.equal((await grant(link, dev, [])).ok, true)
    }
    assert(signal.aborted)
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(answers, [false])
    assert(!(await call('answer', { id, approval: job.approval.id, accept: true })).job)
  }
})

test('手机执行 · Mac 撤销后重新配对不能让进行中的旧授权写入新设备', async () => {
  const { link, call, bind, catalog } = fixture(async () => {})
  await bind()
  const device = (await link.management()).devices[0]
  const list = catalog.list
  const { promise, resolve } = Promise.withResolvers()
  catalog.list = () => promise
  const pending = grant(link, device)
  await call('unlink')
  await bind()
  resolve(await list())
  assert.equal((await pending).ok, false)
  assert.equal(link.admin('list').devices[0].remote, undefined)
})

test('手机执行 · 延迟授予遇到管理界面断开或权限已更改，旧请求不能生效', async () => {
  const { link, bind, call, catalog } = fixture(async () => {})
  await bind()
  const device = (await link.management()).devices[0]
  const decision = {
    action: 'remote',
    id: device.id,
    boundAt: device.boundAt,
    previous: [],
    remote: [project],
  }
  assert.equal((await link.review(decision, () => false)).ok, false)
  assert.deepEqual((await call('activity')).remote, [])
  catalog.snapshot = async () => {
    await grant(link, device)
    return { projects: [], threads: [] }
  }
  assert.equal((await call('snapshot')).error, 'busy')
  assert.equal((await call('status')).stage, 'bound')
})

test('手机执行 · 归档或迁出会话后不再回显最近任务与审批', async () => {
  const { catalog, call, params } = await ready(async (input) => {
    input.onThread('real-thread')
    input.onTurn('turn')
    input.onText('应隐藏的历史')
  })
  await call('submit', params)
  await poll(call, 'completed')
  catalog.validateTarget = async () => {
    throw Error('moved')
  }
  assert.equal((await call('activity')).error, 'unavailable')
  assert.equal((await call('activity')).job, undefined)
  assert.equal((await call('submit', params)).error, 'expired')
})

test('手机执行 · 初次入库晚于进度查询时保留同一任务，核实归属前不返回内容或接受审批', async () => {
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  let runs = 0
  const { catalog, call, params } = await ready(async (input) => {
    runs++
    input.onThread('real-thread')
    input.onTurn('real-turn')
    input.onText('暂时不可见')
    started.resolve()
    const approved = await input.approve({ kind: 'command', title: '执行', detail: 'pwd' })
    input.onText(approved ? '已完成' : '已拒绝')
  })
  let indexed = false
  catalog.validateTarget = async (scope, projectId, cwd, thread, firstIndex) => {
    if (thread && firstIndex) {
      await gate.promise
      indexed = true
    } else if (thread && !indexed) {
      throw Error('过早复查会话')
    }
  }
  await call('submit', params)
  await started.promise
  for (const status of [
    await call('activity'),
    (await call('snapshot')).control,
    await call('submit', params),
  ]) {
    assert.equal(status.epoch, params.epoch)
    assert.equal(status.job.state, 'running')
    assert.equal(status.job.thread, undefined)
    assert.equal(status.job.approval, undefined)
    assert.equal(status.job.output, '')
    assert.equal(status.job.messages, undefined)
  }
  gate.resolve()
  const job = await poll(call, 'approval')
  assert.ok(job.thread && job.turn)
  await call('answer', { id, approval: job.approval.id, accept: true })
  assert.equal((await poll(call, 'completed')).output, '已完成')
  assert.equal(runs, 1)
})

test('手机执行 · 新会话索引期间可停止、撤权，迟到的完成结果不泄漏', async () => {
  for (const op of ['stop', 'revoke']) {
    const gate = Promise.withResolvers()
    let signal
    const { call, catalog, params, link } = await ready(async (input) => {
      signal = input.signal
      input.onThread('real-thread')
      input.onTurn('real-turn')
      input.onText('不应回传')
    })
    catalog.validateTarget = async (scope, projectId, cwd, thread, firstIndex) => {
      if (firstIndex) {
        await gate.promise
      }
    }
    await call('submit', params)
    await poll(call, 'running')
    if (op === 'stop') {
      await call('stop', { id })
    } else {
      const device = (await link.management()).devices[0]
      assert.equal((await grant(link, device, [])).ok, true)
    }
    assert(signal.aborted)
    gate.resolve()
    const result = await call('activity')
    assert.equal(result.job?.state, op === 'stop' ? 'stopped' : undefined)
    assert(!JSON.stringify(result).includes('不应回传'))
  }
})

test('手机引导 · 绑定原任务和原轮次，重复投递只追加一次，不能绕过审批或启动新轮次', async () => {
  let runs = 0
  const additions = []
  const arrival = Promise.withResolvers()
  const accept = Promise.withResolvers()
  const approve = Promise.withResolvers()
  const { call, params, packet } = await ready(async (q) => {
    runs++
    q.onThread('real-thread')
    q.onTurn('original-turn')
    q.onSteer(async (text, clientId) => {
      additions.push([text, clientId])
      arrival.resolve()
      await accept.promise
    })
    await approve.promise
    await q.approve({ kind: 'command', title: '需确认', detail: 'pwd' })
    q.onText('完成')
  })
  await call('submit', params)
  const job = await poll(call, 'running')
  assert.ok(job.canSteer)
  const req = {
    id: job.id,
    turn: job.turn,
    epoch: params.epoch,
    text: '请缩小范围',
    requestId: 'a'.repeat(32),
  }
  await assert.rejects(packet('steer', { ...req, text: '  ' }))
  await assert.rejects(packet('steer', { ...req, thread: 'evil' }))
  assert.equal((await packet('steer', req)('101', false, false)).error, 'denied')
  for (const field of ['turn', 'id', 'epoch']) {
    assert.ok((await call('steer', { ...req, [field]: 'e'.repeat(req[field].length) })).error)
  }
  const a = call('steer', req)
  await arrival.promise
  const b = call('steer', req)
  assert.equal((await call('steer', { ...req, text: '不同要求' })).error, 'conflict')
  assert.equal((await call('steer', { ...req, requestId: 'e'.repeat(32) })).error, 'busy')
  assert.equal((await call('activity')).job.canSteer, false)
  accept.resolve()
  for (const result of await Promise.all([a, b])) {
    assert.equal(result.job.id, job.id)
    assert.equal(result.job.turn, job.turn)
    assert.equal(result.job.state, 'running')
    assert.deepEqual(result.job.acceptedGuidance, [req.requestId])
  }
  approve.resolve()
  const pending = await poll(call, 'approval')
  assert.equal(pending.canSteer, false)
  const next = { ...req, requestId: 'c'.repeat(32) }
  assert.equal((await call('steer', next)).error, 'steer_closed')
  await call('answer', { id: job.id, approval: pending.approval.id, accept: false })
  await poll(call, 'completed')
  assert.equal((await call('steer', next)).error, 'steer_closed')
  assert.equal((await call('steer', req)).job.state, 'completed')
  assert.equal(runs, 1)
  assert.deepEqual(additions, [[req.text, req.requestId]])
})

test('手机引导 · 报错不中断原任务，撤权时不返回迟到的回执', async () => {
  const waiting = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { call, params, link } = await ready(async (q) => {
    q.onThread('real-thread')
    q.onTurn('original-turn')
    q.onSteer(async (text) => {
      if (text === '过期') {
        throw Object.assign(Error(), { code: 'conflict' })
      }
      waiting.resolve()
      await release.promise
    })
    await new Promise((resolve) => q.signal.addEventListener('abort', resolve, { once: true }))
  })
  await call('submit', params)
  const job = await poll(call, 'running')
  const req = {
    id: job.id,
    turn: job.turn,
    epoch: params.epoch,
    text: '过期',
    requestId: 'a'.repeat(32),
  }
  assert.equal((await call('steer', req)).error, 'steer_closed')
  assert.equal((await call('activity')).job.state, 'running')
  const pending = call('steer', { ...req, text: '下一条', requestId: 'c'.repeat(32) })
  await waiting.promise
  const device = (await link.management()).devices[0]
  assert.ok((await grant(link, device, [])).ok)
  release.resolve()
  assert.deepEqual(await pending, { error: 'busy' })
  assert.equal((await call('activity')).job, undefined)
})

// 两个助手故意使用同名、同路径项目，检验授权和路由依靠独立指纹。
const dshProject = 'a'.repeat(64)
const access = (link, device, read = [dshProject], remote = []) =>
  link.review({
    action: 'dsh',
    id: device.id,
    boundAt: device.boundAt,
    previous: device.dsh || { read: [], remote: [] },
    next: { read, remote },
  })
function multi(run, runCodex = async () => assert.fail('不应调用 Codex'), dshOnly = false) {
  const workspace = { id: 'dsh:w', name: '产品', roots: ['/test'], fingerprint: dshProject }
  const catalog = {
    async list() {
      return { owner: 'dsh-account', projects: [workspace] }
    },
    async snapshot(scope, key) {
      assert.deepEqual(scope, { owner: 'dsh-account', projects: [dshProject] })
      const project = reference(key, workspace.id)
      return {
        projects: [{ id: project, name: workspace.name, directoryHint: 'test' }],
        threads: [
          {
            id: reference(key, workspace.id, 'desk'),
            project,
            title: '原会话',
            branch: '',
            updated: 100,
          },
        ],
        partial: false,
      }
    },
    async history(scope, secret, p, t) {
      const { threads } = await this.snapshot(scope, secret)
      if (threads[0].id !== t || threads[0].project !== p) {
        throw Error('跨助手读取')
      }
      return { turns: [{ messages: [{ text: '桌面历史', user: false }] }], next: null }
    },
    async executionTarget(scope, secret, p, t) {
      const { threads } = await this.snapshot(scope, secret)
      assert.equal(p, threads[0].project)
      if (t) {
        assert.equal(t, threads[0].id)
      }
      return { projectId: workspace.id, cwd: '/test', threadId: t ? 'desk' : undefined }
    },
    async validateTarget(scope, project, cwd) {
      assert.deepEqual(scope, { owner: 'dsh-account', projects: [dshProject] })
      assert.equal(project, 'dsh:w')
      assert.equal(cwd, '/test')
    },
  }
  const f = fixture(runCodex, { catalog, run, binary: '/dsh', home: '/dsh-home' }, dshOnly)
  return { ...f, dsh: catalog, device: () => f.link.admin('list').devices[0] }
}

test('DeepSeek · 旧设备不继承授权，同目录分别控制可读与可执行，伪造路由被拒绝', async () => {
  const { link, bind, device, call, packet } = multi(async () => assert.fail())
  await bind()
  const admin = await link.management()
  assert.equal(admin.dshWorkspaces[0].fingerprint, dshProject)
  assert.equal((await grant(link, device())).ok, true)
  assert.equal((await call('snapshot')).projects.length, 1)
  const before = device()
  assert.equal((await access(link, before, [project])).ok, false)
  assert.throws(() => access(link, before, [], [dshProject]))
  assert.equal((await access(link, before)).ok, true)
  assert.equal((await access(link, before, [dshProject], [dshProject])).ok, false)
  const snap = await call('snapshot')
  const [history] = snap.threads
  assert.equal(history.provider, 'dsh')
  assert.equal(snap.projects[1].provider, 'dsh')
  assert.equal(snap.control.remote.length, 1)
  assert.notEqual(history.project, snap.control.remote[0])
  assert.ok(snap.control.readable.includes(history.project))
  const data = await call('history', { project: history.project, thread: history.id })
  assert.equal(data.turns[0].messages[0].text, '桌面历史')
  const params = { id, epoch: snap.control.epoch, project: history.project, text: '试运行' }
  assert.equal((await call('submit', params)).error, 'denied')
  await assert.rejects(packet('submit', { ...params, provider: 'dsh' })())
  assert.equal((await access(link, device(), [])).ok, true)
  assert.equal((await call('snapshot')).threads.length, 0)
  assert.ok(!(await call('activity')).readable.includes(history.project))
  assert.equal((await call('activity')).remote.length, 1)
})

test('DeepSeek · 按原助手续聊，单次审批、停止与撤权隔离，禁用同轮引导', async () => {
  const decisions = []
  const { link, call, device, bind } = multi(async (q) => {
    assert.equal(q.binary, '/dsh')
    assert.equal(q.home, '/dsh-home')
    assert.equal(q.threadId, 'desk')
    q.onThread('desk')
    q.onTurn('turn')
    const allowed = await q.approve({ kind: 'file', title: '测试', detail: 'test.txt' })
    decisions.push(allowed)
    if (allowed) {
      q.onText('DSH_DONE')
    }
  })
  await bind()
  await access(link, device(), [dshProject], [dshProject])
  const { threads, control } = await call('snapshot')
  const params = {
    id,
    epoch: control.epoch,
    project: threads[0].project,
    thread: threads[0].id,
    text: '续聊',
  }
  await call('submit', params)
  const job = await poll(call, 'approval')
  assert.equal(job.provider, 'dsh')
  assert.equal(job.canSteer, false)
  assert.equal(
    (
      await call('steer', {
        id,
        epoch: control.epoch,
        turn: job.turn,
        text: '继续',
        requestId: 'd'.repeat(32),
      })
    ).error,
    'steer_closed'
  )
  await call('answer', { id, approval: job.approval.id, accept: true })
  assert.equal((await poll(call, 'completed')).output, 'DSH_DONE')
  for (const stop of [true, false]) {
    const next = { ...params, id: randomBytes(16).toString('hex') }
    await call('submit', next)
    await poll(call, 'approval')
    if (stop) {
      await call('stop', { id: next.id })
      await poll(call, 'stopped')
    } else {
      await access(link, device(), [])
      assert.equal((await call('activity')).job, undefined)
    }
  }
  assert.deepEqual(decisions, [true, false, false])
})

test('DeepSeek · 另一助手离线时可单独访问，账号变更后不保留历史或控制', async () => {
  const { link, device, bind, dsh, call, catalog } = multi(async () => assert.fail())
  await bind()
  await access(link, device(), [dshProject], [dshProject])
  const list = catalog.list
  catalog.list = async () => ({ owner: 'other', projects: [] })
  const only = await call('snapshot')
  assert.equal(only.projects.length, 1)
  assert.equal(only.threads[0].provider, 'dsh')
  assert.equal(only.partial, true)
  catalog.list = list
  dsh.list = async () => ({
    owner: 'changed',
    projects: [{ id: 'dsh:w', fingerprint: 'f'.repeat(64) }],
  })
  const changed = await call('snapshot')
  assert.equal(changed.threads.length, 0)
  assert.equal(changed.control.remote.length, 0)
  assert.equal(changed.partial, true)
  dsh.list = async () => {
    throw Error('offline')
  }
  assert.equal((await access(link, device(), [])).ok, true)
  assert.equal(device().dsh, undefined)
})

test('DeepSeek · 同一目录的手机任务跨助手互斥，撤销后未完成的快照不回传', async () => {
  const { link, device, bind, call, client, dsh } = multi(async (q) => {
    q.onThread('cowork-temp')
    await q.approve({ kind: 'file', title: '测试', detail: 'test.txt' })
  })
  await bind()
  await access(link, device(), [dshProject], [dshProject])
  const other = client('1234')
  const { code } = await other('begin', { invite: link.invite().code })()
  link.admin('approve', code)
  await other('confirm', { code })()
  const second = link.admin('list').devices[1]
  await grant(link, second)
  const d = await call('activity')
  await call('submit', { id, epoch: d.epoch, project: d.remote[0], text: '写入' })
  await poll(call, 'approval')
  const c = await other('activity')()
  assert.equal(
    (await other('submit', { id, epoch: c.epoch, project: c.remote[0], text: '写入' })()).error,
    'busy'
  )
  const original = dsh.snapshot
  dsh.snapshot = async (...args) => {
    await access(link, device(), [])
    return original(...args)
  }
  assert.deepEqual(await call('snapshot'), { error: 'busy' })
})

test('多人配对 · 邀请只对指定 Mac 有效，轮换、过期或使用后不再接单', async (t) => {
  const a = fixture()
  const b = fixture()
  const first = a.link.invite()
  assert.equal((await a.call('begin')).error, 'invitation')
  assert.equal((await b.call('begin', { invite: first.code })).error, 'invitation')
  assert.equal(b.link.admin('list').pending.length, 0)
  const next = a.link.invite(true)
  assert.notEqual(next.code, first.code)
  for (const invite of ['123456', '12345678X', 'ABCD23456789', 12345678]) {
    await assert.rejects(a.call('begin', { invite }))
  }
  assert.equal((await a.call('begin', { invite: first.code })).error, 'invitation')
  const requests = await Promise.all(
    ['100', '200'].map((id) => a.client(id)('begin', { invite: next.code })())
  )
  assert.equal(requests.filter((r) => r.stage === 'pending').length, 1)
  assert.equal(a.link.registration().invite, null)
  const row = a.link.admin('list').pending[0]
  a.link.admin('deny', row.code)
  assert.equal((await a.call('begin', { invite: next.code })).error, 'invitation')
  assert.equal(a.link.registration().devices.length, 0)
  const expired = b.link.invite()
  t.mock.method(Date, 'now', () => expired.expires + 1)
  assert.equal((await b.call('begin', { invite: expired.code })).error, 'invitation')
  assert.equal(b.link.registration().invite, null)
})

test('手机配对 · 仅安装 DeepSeek 时，首次绑定及撤权后保持空列表，需另行授权', async () => {
  const { link, bind, device, call, catalog } = multi(async () => assert.fail(), undefined, true)
  catalog.list = async () => {
    throw Error('未安装 Codex')
  }
  await bind()
  const empty = await call('snapshot')
  assert.deepEqual(empty.projects, [])
  assert.deepEqual(empty.threads, [])
  assert.deepEqual((await call('activity')).readable, [])
  assert.deepEqual(empty.control.remote, [])
  assert.equal((await access(link, device())).ok, true)
  const snap = await call('snapshot')
  assert.equal(snap.projects.length, 1)
  assert.equal(snap.projects[0].provider, 'dsh')
  assert.deepEqual(snap.control.remote, [])
  assert.equal((await access(link, device(), [])).ok, true)
  assert.deepEqual((await call('snapshot')).projects, [])
})

test('手机写锁 · 仅允许为当前设备、会话和原文创建一次分支，重复报文不重复执行', async () => {
  const runs = []
  const { params, call, packet, catalog } = await ready(async (q) => {
    runs.push(q)
    if (!q.threadId) {
      q.onThread('real-thread')
    } else if (!q.forkTurnId) {
      throw Object.assign(Error('thread real-thread already has an active writer'), {
        code: 'thread_busy',
      })
    } else {
      assert.equal(q.threadId, 'real-thread')
      assert.equal(q.forkTurnId, 'private-last-turn')
      q.onThread('private-fork')
      await q.validate()
      q.onTurn('fork-turn')
    }
  })
  const original = catalog.executionTarget
  catalog.executionTarget = async (...args) => ({
    ...(await original(...args)),
    completedTurn: 'private-last-turn',
  })
  await call('submit', params)
  const { thread } = await poll(call, 'completed')
  const locked = { ...params, thread, id: 'c'.repeat(32) }
  await call('submit', locked)
  const failure = await poll(call, 'failed')
  assert.equal(failure.error, 'thread_busy')
  assert.equal(failure.canFork, true)
  assert.equal(runs[0].sharedOwner, undefined)
  assert.equal(runs[1].sharedOwner, process.platform === 'darwin' ? 'owner' : undefined)
  assert.ok(!JSON.stringify(failure).includes('real-thread'))
  const fork = { ...locked, id: 'd'.repeat(32), forkFromJob: locked.id }
  for (const altered of [
    { thread: 'a'.repeat(64) },
    { text: '换一条消息' },
    { forkFromJob: 'e'.repeat(32) },
  ]) {
    assert.equal((await call('submit', { ...fork, ...altered })).error, 'fork_changed')
  }
  await assert.rejects(packet('submit', { ...fork, forkTurnId: 'arbitrary' })())
  await assert.rejects(packet('submit', { ...fork, sharedOwner: 'owner' })())
  const start = await call('submit', fork)
  assert.equal(start.job.forkedFrom, thread)
  const branch = await poll(call, 'completed')
  assert.equal(runs[2].sharedOwner, undefined)
  assert.equal(branch.forkFromJob, locked.id)
  assert.ok(branch.thread && branch.thread !== thread)
  assert.ok(!JSON.stringify(branch).includes('private-'))
  assert.equal((await call('submit', fork)).job.thread, branch.thread)
  assert.equal((await call('submit', { ...fork, id: 'e'.repeat(32) })).error, 'fork_changed')
  assert.equal(runs.length, 3)
})

test('手机写锁 · 分支确认期间原会话已更新时停止，不能用新记录替换已选轮次', async () => {
  let count = 0
  const { params, call, catalog } = await ready(async (q) => {
    count++
    if (!q.threadId) {
      q.onThread('real-thread')
      return
    }
    throw Object.assign(Error(), { code: 'thread_busy' })
  })
  const original = catalog.executionTarget
  let completedTurn = 'original'
  catalog.executionTarget = async (...args) => ({ ...(await original(...args)), completedTurn })
  await call('submit', params)
  const { thread } = await poll(call, 'completed')
  const request = { ...params, thread, id: 'd'.repeat(32) }
  await call('submit', request)
  assert.equal((await poll(call, 'failed')).canFork, true)
  completedTurn = 'later'
  await call('submit', { ...request, id: 'e'.repeat(32), forkFromJob: request.id })
  assert.equal((await poll(call, 'failed')).error, 'fork_changed')
  assert.equal(count, 2)
})

test(
  '手机共享 · 授权执行后续聊默认尝试复用，发出后未确认归属时停止提示核对',
  { skip: process.platform !== 'darwin' },
  async () => {
    let runs = 0
    const { call, params } = await ready(async (q) => {
      runs++
      assert.equal(q.sharedOwner, runs > 1 ? 'owner' : undefined)
      q.onThread('real-thread')
      if (runs === 3) {
        q.onSharedSubmit()
        await new Promise((resolve) => q.signal.addEventListener('abort', resolve, { once: true }))
      }
    })
    await call('submit', params)
    const { thread } = await poll(call, 'completed')
    await call('submit', { ...params, thread, id: 'c'.repeat(32) })
    await poll(call, 'completed')
    const { epoch } = await call('activity')
    assert.equal(epoch, params.epoch)
    const job = { ...params, thread, id: 'd'.repeat(32), epoch }
    await call('submit', job)
    await poll(call, 'running')
    const stopped = await call('stop', { id: job.id })
    assert.equal(stopped.job.error, 'delivery_unknown')
    assert.equal(stopped.job.state, 'failed')
    assert.equal((await call('submit', job)).job.error, 'delivery_unknown')
    assert.equal(runs, 3)
  }
)

test('只读范围 · 指定手机新增只读项目，过期或解绑的确认无效',async()=>{
 const {link,bind,catalog,call}=fixture(async()=>assert.fail())
 const extra='9'.repeat(64)
 catalog.list=async()=>({owner:'owner',unreadable:[],projects:[project,extra].map((fingerprint,i)=>({fingerprint,name:'同名',id:'d'+i,roots:['/test'+i]}))})
 await bind()
 const {devices:[d],shareToken}=await link.management()
 const before=await call('snapshot')
 assert.deepEqual(before.projects,[project])
 assert.equal(before.partial,false)
 const share={action:'share',token:shareToken,id:d.id,boundAt:d.boundAt,pairing:d.pairing,previous:[project],read:[project,extra],remote:[]}
 assert.ok((await link.review(share)).ok)
 assert.deepEqual((await call('snapshot')).projects,[project,extra])
 assert.deepEqual((await link.management()).devices[0].remote,[])
 assert.equal((await link.review(share)).ok,false)
 const next={...share,token:(await link.management()).shareToken,read:[project],previous:[project,extra]}
 assert.ok((await link.review(next)).ok)
 assert.deepEqual((await call('snapshot')).projects,[project])
 const list=catalog.list
 catalog.list=async()=>({owner:'owner',projects:[],unreadable:[project]})
 assert.equal((await call('snapshot')).partial,true)
 assert.deepEqual((await link.management()).devices[0].read,[project])
 catalog.list=async()=>({owner:'owner',projects:[],unreadable:[]})
 await call('snapshot')
 catalog.list=list
 assert.deepEqual((await call('snapshot')).projects,[])
 assert.deepEqual((await link.management()).devices[0].read,[])
 const token=(await link.management()).shareToken
 await call('unlink')
 assert.equal((await link.review({...share,token,previous:[project]})).ok,false)
})

test('只读确认发现移除或切换账号后，旧令牌不可复用，重新加入不恢复执行授权', async () => {
  for (const event of ['switch','remove','interrupted']) {
    const removed = event === 'remove'
    const { link, bind, catalog } = fixture(async () => assert.fail())
    const extra = '9'.repeat(64)
    const projects = [project, extra].map((fingerprint, i) => ({
      fingerprint,
      id: String(i),
      roots: ['/test' + i],
      name: '项目' + i,
    }))
    const full = { owner: 'owner', projects, unreadable: [] }
    catalog.list = async () => full
    await bind()
    assert.ok((await grant(link, (await link.management()).devices[0])).ok)
    const {
      devices: [d],
      shareToken,
    } = await link.management()
    const request = {
      action: 'share',
      token: shareToken,
      id: d.id,
      boundAt: d.boundAt,
      pairing: d.pairing,
      previous: [project],
      read: [project, extra],
      remote: [project],
    }
    if (event === 'interrupted') {
      const pending = Promise.withResolvers()
      catalog.list = () => pending.promise
      const sharing = link.review(request)
      catalog.list = async () => full
      assert.equal((await link.management(true)).shareToken, shareToken)
      pending.reject(Error('切换账号'))
      await assert.rejects(sharing)
    } else {
      catalog.list = async () =>
        removed ? { ...full, projects: projects.slice(1) } : { ...full, owner: 'other' }
      assert.equal((await link.review(request)).ok, false)
    }
    catalog.list = async () => full
    assert.equal((await link.review(request)).ok, false)
    const updated = await link.management()
    assert.notEqual(updated.shareToken, shareToken)
    if (removed) {
      assert.deepEqual(updated.devices[0].read, [])
      assert.deepEqual(updated.devices[0].remote, [])
    }
  }
})

test('仅新增只读共享时，审批和在途任务仍可继续，旧只读列表支持缩减', async () => {
  const { call, bind, catalog, link } = fixture(async (input) => {
    input.onThread('real-thread')
    input.onTurn('real-turn')
    const approved = await input.approve({ kind: 'command', title: '检查', detail: 'pwd' })
    input.onText(approved ? '继续' : '取消')
  })
  const extra = '8'.repeat(64)
  const list = await catalog.list()
  catalog.list = async () => ({
    owner: list.owner,
    unreadable: [],
    projects: [list.projects[0], { ...list.projects[0], id: 'new', fingerprint: extra }],
  })
  await bind()
  assert.ok((await grant(link, (await link.management()).devices[0])).ok)
  const state = await link.management()
  const { remote, epoch } = await call('activity')
  await call('submit', { epoch, id, project: remote[0], text: '测试任务' })
  const job = await poll(call, 'approval')
  const [d] = state.devices
  const change = {
    action: 'share',
    id: d.id,
    boundAt: d.boundAt,
    pairing: d.pairing,
    token: state.shareToken,
    previous: [project],
    read: [project, extra],
    remote: [project],
  }
  assert.ok((await link.review(change)).ok)
  assert.equal((await call('activity')).job.approval.id, job.approval.id)
  await call('answer', { id, approval: job.approval.id, accept: true })
  assert.equal((await poll(call, 'completed')).output, '继续')
  const old = Array.from({ length: 3500 }, (_, i) => i.toString(16).padStart(64, '0'))
  assert.ok(
    mod.exports.phoneList.safeParse({ ...state, defaultRead: old, devices: [{ ...d, read: old }] })
      .success
  )
  const reduced = mod.exports.phoneDecision.parse({ ...change, previous: old, read: old.slice(0,1024) })
  assert.ok(Buffer.byteLength(JSON.stringify(['review', reduced]) + '\n') <= mod.exports.adminMessageLimit)
  assert.equal(mod.exports.phoneDecision.safeParse({ ...change, read: old }).success, false)
})

test('原会话排队仅适用于授权的工作区、原任务及原文，等待期间可撤回，空闲后仅发送一次', async () => {
  let busy = true,
    received = 0,
    checks = 0
  const { link, call, params } = await ready(async (q) => {
    if (!q.threadId) {
      q.onThread('real-thread')
      return
    }
    if (busy) {
      throw Object.assign(Error(), { code: 'thread_busy' })
    }
    if (++checks === 1) {
      throw Object.assign(Error(), { code: 'thread_active' })
    }
    received++
    assert.equal(q.threadId, 'real-thread')
    assert.equal(q.forkTurnId, undefined)
    q.onThread('real-thread')
    q.onTurn('accepted')
  })
  const device = (await link.management()).devices[0]
  assert.equal((await call('activity')).queue, undefined)
  const update = {
    action: 'remote',
    id: device.id,
    boundAt: device.boundAt,
    previous: [project],
    remote: [project],
    previousQueue: [],
    queue: [project],
  }
  assert.equal((await link.review({ ...update, queue: [thread] })).ok, false)
  assert.ok((await link.review(update)).ok)
  assert.equal((await link.review(update)).ok, false)
  const { epoch, queue } = await call('activity')
  assert.deepEqual(queue, [params.project])
  await call('submit', { ...params, epoch })
  const { thread: original } = await poll(call, 'completed')
  const submit = { ...params, epoch, thread: original, id: 'c'.repeat(32) }
  await call('submit', submit)
  await poll(call, 'failed')
  const pending = { ...submit, id: 'd'.repeat(32), queueFromJob: submit.id }
  assert.equal((await call('submit', { ...pending, text: '不同的内容' })).error, 'denied')
  assert.equal((await call('submit', pending)).job.queue, 'waiting')
  assert.equal((await call('stop', { id: pending.id, withdraw: true })).job.queue, 'withdrawn')
  const retry = { ...submit, id: 'e'.repeat(32) }
  await call('submit', retry)
  await poll(call, 'failed')
  const final = { ...pending, id: 'f'.repeat(32), queueFromJob: retry.id }
  assert.equal((await call('submit', final)).job.queue, 'waiting')
  busy = false
  await new Promise((resolve) => setTimeout(resolve, 5300))
  assert.equal((await call('activity')).job.queue, 'waiting')
  await new Promise((resolve) => setTimeout(resolve, 5100))
  assert.equal((await poll(call, 'completed')).queue, 'accepted')
  assert.equal((await call('submit', final)).job.state, 'completed')
  assert.equal((await call('stop', { id: final.id, withdraw: true })).error, 'expired')
  assert.equal(received, 1)
})
