import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build, buildSync } from 'esbuild'
import { api, fixture, until, done } from './agent-fixture.mjs'
import { phoneClaude } from './agent-phone-claude.mjs'
import { phoneProject } from './agent-phone-project.mjs'

const dir = mkdtempSync(join(tmpdir(), 'agent-phone-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const outfile = join(dir, 'agent-phone.cjs')
buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: [
      'agents/phone',
      'agents/adapters/codex',
      'agents/phone-workspace',
      'pwa/agent-bridge',
      'phone-publisher',
      'pwa/phone-service',
      'pwa/remote',
      'pwa/link',
      'pwa/desktop-admin',
    ]
      .map((name) => "export * from './src/" + name + "'")
      .join('\n'),
  },
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile,
})
const {
  PhoneAdmin,
  PhoneAgents,
  phonePublisher,
  createCodexProgramAdapter,
  phoneWorkspaces,
  bindPhoneAdmin,
  publishPhoneCoordination,
  RemoteTasks,
  openPhoneService,
  newKeys,
} = createRequire(import.meta.url)(outfile)
const key = randomBytes(32)
const cipher = {
  seal(text) {
    const iv = randomBytes(12)
    const c = createCipheriv('aes-256-gcm', key, iv)
    const data = Buffer.concat([c.update(text, 'utf8'), c.final()])
    return Buffer.concat([iv, c.getAuthTag(), data])
  },
  open(data) {
    const c = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
    c.setAuthTag(data.subarray(12, 28))
    return Buffer.concat([c.update(data.subarray(28)), c.final()]).toString()
  },
}
const device = {
  id: 'a'.repeat(64),
  account: '12',
  kind: 'iPhone',
  boundAt: 5,
  pairing: randomUUID(),
}
const second = { ...device, id: 'b'.repeat(64), pairing: randomUUID() }
const list = { op: 'agents', protocol: 'remoteTextV1', ts: Date.now(), action: 'list' }
const request = (host, input = {}, identity = device) =>
  host.handle({ type: 'request', device: identity, request: { ...list, ...input } })
const sync = (host, devices = [device]) => host.handle({ type: 'sync', devices })

function create(t, config = {}) {
  const base = fixture(t)
  const phones = new PhoneAgents({
    db: () => base.db,
    vault: () => cipher,
    service: () => service,
    targets: async () => base.grants.map((access) => ({ access, workspaceLabel: '本机仓库' })),
    remoteStatus: config.remoteStatus,
    publish: config.publish,
  })
  const service = new api.UnifiedAgentService({
    ...base.setup,
    ...config,
    authorize: (ctx) => phones.authorize(ctx),
  })
  const host = phones.host()
  async function grant(name = 'remote', mode = 'execute', identity = device) {
    const { targets, devices } = await phones.state()
    const { id, boundAt, revision } = devices.find((row) => row.id === identity.id)
    const { targetId } = targets.find((t) => t.agentRef === name)
    const change = { id, boundAt, revision, grants: mode ? [{ targetId, mode }] : [] }
    await phones.update(change)
    return { targetId, change }
  }
  const start = async (targetId, extra = {}) => {
    const { epoch } = await request(host)
    const ticket = randomUUID()
    const result = await request(host, {
      action: 'start',
      ticket,
      epoch,
      targetId,
      text: '只发这段文字',
      ...extra,
    })
    assert.equal(result.error, undefined)
    return { epoch, ticket }
  }
  async function state(name) {
    return until(async () => {
      const { job } = await request(host)
      return job?.state === name && job
    })
  }
  t.after(() => phones.close())
  return { ...base, phones, host, grant, start, state, service }
}

test('U08 新实例授权按设备和绑定隔离，保存时加密并校验修订，新协议拒绝额外字段', async (t) => {
  const { phones, host, grant, db } = create(t)
  await sync(host, [device, second])
  assert.deepEqual((await request(host)).items, [])
  await assert.rejects(grant('remote', 'view'))
  const { targetId, change } = await grant()
  await assert.rejects(phones.update(change))
  const page = await request(host)
  assert.equal(page.items[0].targetId, targetId)
  assert.equal(page.items[0].agentRef, undefined)
  assert.equal(page.items[0].workspaceLabel, undefined)
  assert.equal((await request(host, {}, second)).items.length, 0)
  assert.equal((await request(host, { protocol: 'legacy' })).error, 'denied')
  assert.equal((await request(host, { url: 'https://forged.example' })).error, 'denied')
  assert.equal((await request(host, { id: second.id })).error, 'denied')
  const row = db.prepare('SELECT body FROM agent_phone_v1').get()
  assert.equal(Buffer.from(row.body).includes(Buffer.from(targetId)), false)
  const replacement = phones.host()
  await sync(replacement)
  assert.equal((await request(replacement)).items.length, 1)
  assert.equal((await request(host)).error, 'unavailable')
  await sync(replacement, [])
  const rebound = { ...device, pairing: randomUUID() }
  await sync(replacement, [rebound])
  assert.deepEqual((await request(replacement, {}, rebound)).items, [])
  assert.equal((await request(replacement)).error, 'denied')
})

test('U08 本机授权不暴露路径，改成仅查看后能查本设备上次答复，不能启动、跨设备查阅或沿用旧 epoch', async (t) => {
  const { host, grant, start, state, runs, root } = create(t)
  await sync(host, [device, second])
  const { targetId } = await grant('claude')
  const first = await start(targetId)
  const completed = await state('completed')
  assert.equal(completed.text, 'claude')
  assert.equal(runs[0].access.root, root)
  assert.equal(JSON.stringify(await request(host)).includes(root), false)
  await grant('claude', 'view')
  const { epoch } = await request(host)
  assert.notEqual(epoch, first.epoch)
  const view = await request(host, { action: 'view', epoch, targetId })
  assert.equal(view.last.text, 'claude')
  const again = { action: 'start', ticket: randomUUID(), targetId, text: '执行' }
  assert.equal((await request(host, { ...again, epoch: first.epoch })).error, 'expired')
  assert.equal((await request(host, { ...again, epoch })).error, 'denied')
  await grant('claude', 'view', second)
  const other = await request(host, {}, second)
  assert.equal(
    (await request(host, { action: 'view', targetId, epoch: other.epoch }, second)).last,
    undefined
  )
  assert.equal(runs.length, 1)
})

test('R05 每次远程发送由原设备批准，拒绝、重放、重复请求和撤权不会外发正文', async (t) => {
  const { host, grant, start, state, runs } = create(t)
  await sync(host, [device, second])
  const { targetId } = await grant()
  await grant('remote', 'execute', second)
  const refused = await start(targetId)
  const { approval } = await state('approval')
  assert.equal(approval.action, 'outboundText')
  assert.equal(approval.text, '只发这段文字')
  assert.equal(approval.destination, 'https://knowledge.example/a2a')
  assert.equal(runs.length, 0)
  const decide = { action: 'decide', ...refused, approvalId: approval.approvalId, allow: true }
  assert.equal((await request(host, decide, second)).error, 'expired')
  await request(host, { ...decide, allow: false })
  await state('rejected')
  assert.equal(runs.length, 0)
  const next = await start(targetId)
  const approved = await state('approval')
  assert.notEqual(approved.approval.approvalId, approval.approvalId)
  assert.equal((await request(host, decide)).error, 'expired')
  await request(host, {
    action: 'decide',
    ...next,
    allow: true,
    approvalId: approved.approval.approvalId,
  })
  const result = await state('completed')
  assert.equal(result.text, '已收到')
  assert.equal(runs[0].text, '只发这段文字')
  assert.equal(runs[0].access.root, undefined)
  await request(host, { action: 'start', ...next, targetId, text: '只发这段文字' })
  await state('completed')
  assert.equal(runs.length, 1)
  await start(targetId)
  await state('approval')
  await grant('remote', null)
  assert.deepEqual((await request(host)).items, [])
  assert.equal((await request(host)).job, undefined)
  assert.equal(runs.length, 1)
})

test('R05 异步任务查单、补充和取消仅使用主进程持有的引用，补充重新审批', async (t) => {
  const ref = randomUUID()
  const calls = []
  const { host, grant, start, state } = create(t, {
    remote: async (input) => {
      calls.push(input)
      return { state: 'inputRequired', answer: { outcome: 'clarify', text: '请补充' } }
    },
    validateRefs: async (_ctx, task) => task.continuationRef === ref,
    remoteStatus: async (_ctx, _access, _id, action) =>
      action === 'cancel'
        ? { state: 'cancelled', canQuery: false, seq: 3 }
        : { state: 'inputRequired', canQuery: true, seq: 2, continuationRef: ref },
  })
  await sync(host)
  const { targetId } = await grant()
  async function send(supplement) {
    const command = await start(targetId, { supplement })
    const approval = (await state('approval')).approval
    await request(host, {
      action: 'decide',
      allow: true,
      approvalId: approval.approvalId,
      ...command,
    })
    await until(async () => (await request(host)).job?.canSupplement)
    return command
  }
  const original = await send(false)
  const checked = await request(host, { action: 'query', ...original })
  assert.equal(JSON.stringify(checked).includes(ref), false)
  const second = await send(true)
  assert.equal(calls[1].continuationRef, ref)
  const cancelled = await request(host, { action: 'cancel', ...second })
  assert.equal(cancelled.job.state, 'cancelled')
})

test('R05 受托管宿主使用真实父子 IPC，子进程断开会撤销在途审批', async (t) => {
  const { phones, grant, runs } = create(t)
  const script = [
    'const host=require(process.argv[1]).managedAgentBridge()',
    "process.on('message',async raw=>{if(raw.send){process.send({result:await host.handle(raw.send)})}})",
  ].join('\n')
  const child = spawn(process.execPath, ['-e', script, outfile], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  t.after(() => child.kill())
  phones.attach(child)
  const channel = {
    handle: (send) =>
      new Promise((resolve) => {
        const receive = (packet) => {
          if (packet.result) {
            child.off('message', receive)
            resolve(packet.result)
          }
        }
        child.on('message', receive)
        child.send({ send })
      }),
  }
  await sync(channel)
  const { targetId } = await grant()
  const { epoch } = await request(channel)
  await request(channel, {
    action: 'start',
    ticket: randomUUID(),
    epoch,
    targetId,
    text: '等待确认',
  })
  await until(async () => (await request(channel)).job?.approval)
  const closed = once(child, 'disconnect')
  child.disconnect()
  await closed
  assert.equal((await phones.state()).connected, false)
  assert.equal(runs.length, 0)
})

test('U08 新版加密手机通道没有本机助手也可绑定，旧目录与执行开关保持隔离', async (t) => {
  const { host, phones, grant, dir } = create(t)
  let state
  const service = await openPhoneService(
    '',
    '',
    undefined,
    () => undefined,
    (value) => {
      state = value
    },
    true,
    undefined,
    dir,
    host
  )
  t.after(() => service.close())
  const { link } = service
  const send = phoneClient(link, state)
  const { code } = await send('begin', { invite: link.invite().code })
  link.admin('approve', code)
  await send('confirm', { code })
  await grant('remote', 'execute', (await phones.state()).devices[0])
  assert.equal((await send('agents', list)).items.length, 1)
  assert.equal((await send('agents', list, false)).error, 'denied')
  assert.equal(JSON.stringify(await send('snapshot')).includes('knowledge'), false)
  await send('unlink')
  assert.deepEqual((await phones.state()).devices, [])
})

test('已配对手机独立授权群发，撤权和重绑作废，旧请求及私信不能重放', async (t) => {
  let state
  const delivered = []
  const dispatcher = phonePublisher(
    () => [{ id: 'd'.repeat(32), title: '设计组', path: 'hidden' }],
    (key) => {
      delivered.push(dispatcher.take(key))
      dispatcher.finish({ key, result: 'published' })
    }
  )
  const { dir, host } = create(t, { publish: dispatcher.publish })
  const service = await openPhoneService(
    '',
    '',
    undefined,
    () => {},
    (v) => {
      state = v
    },
    true,
    undefined,
    dir,
    host
  )
  t.after(() => service.close())
  const { link } = service
  const send = phoneClient(link, state)
  async function bind() {
    const { code } = await send('begin', { invite: link.invite().code })
    link.admin('approve', code)
    await send('confirm', { code })
    const { id, boundAt, pairing } = state.devices[0]
    return { action: 'posting', id, boundAt, pairing, allow: true }
  }
  const grant = await bind()
  const list = { action: 'destinations' }
  assert.equal((await send('announce', list)).error, 'denied')
  assert.ok(link.review(grant).ok)
  assert.equal((await send('snapshot')).posting, true)
  assert.equal((await send('announce', list, false)).error, 'denied')
  const { choices } = await send('announce', list)
  assert.deepEqual(Object.keys(choices[0]).sort(), ['key', 'label'])
  const body = {
    action: 'publish',
    body: '请核对资料',
    destination: choices[0].key,
    requestId: randomUUID(),
  }
  await assert.rejects(send('announce', { ...body, body: ' @昵称 仅私发' }))
  await assert.rejects(send('announce', { ...body, body: 'a'.repeat(2401) }))
  await assert.rejects(send('announce', { ...body, history: true }))
  assert.equal((await send('announce', body)).outcome, 'published')
  assert.equal((await send('announce', body)).outcome, 'uncertain')
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].room, 'd'.repeat(32))
  assert.ok(link.review({ ...grant, previous: state.devices[0].posting, allow: false }).ok)
  assert.equal((await send('announce', body)).error, 'denied')
  assert.ok(link.review(grant).ok)
  assert.equal((await send('announce', body)).error, 'expired')
  await send('unlink')
  await bind()
  assert.ok(!link.review(grant).ok)
  assert.equal((await send('announce', list)).error, 'denied')
})
function phoneIdentity() {
  const pair = createECDH('prime256v1')
  pair.generateKeys()
  return pair
}

function phoneClient(link, state, pair = phoneIdentity()) {
  const key = pair.getPublicKey('base64')
  const context = ['cowork/1', '12', key, link.publicKey].join('|')
  const aes = Buffer.from(
    hkdfSync('sha256', pair.computeSecret(link.publicKey, 'base64'), Buffer.alloc(32), context, 32)
  )
  return async function send(op, params = {}, execute = true) {
    const iv = randomBytes(12)
    const enc = createCipheriv('aes-256-gcm', aes, iv)
    enc.setAAD(Buffer.from('request'))
    const box = Buffer.concat([
      enc.update(JSON.stringify({ ...params, ts: Date.now(), op })),
      enc.final(),
      enc.getAuthTag(),
    ]).toString('base64')
    const wire = { key, box, iv: iv.toString('base64') }
    const body = Buffer.from(JSON.stringify({ wire, account: '12', execute: execute || undefined }))
    const tag = createHmac('sha256', Buffer.from(state.gateway, 'base64'))
      .update(body)
      .digest('hex')
    const result = await link.receive(body, tag)
    const data = Buffer.from(result.box, 'base64')
    const dec = createDecipheriv('aes-256-gcm', aes, Buffer.from(result.iv, 'base64'))
    dec.setAAD(Buffer.from('reply|' + wire.iv))
    dec.setAuthTag(data.subarray(-16))
    return JSON.parse(Buffer.concat([dec.update(data.subarray(0, -16)), dec.final()]).toString())
  }
}

test(
  'A04 旧手机服务未升级时阻止写入，新版套接字与进程必须匹配',
  { skip: process.platform === 'win32' },
  async (t) => {
    const home = mkdtempSync('/tmp/cw-pwa-')
    const socket = join(home, 'admin.sock')
    const server = createServer().listen(socket)
    t.after(() => {
      server.close()
      rmSync(home, { recursive: true, force: true })
    })
    await once(server, 'listening')
    const lock = phoneWorkspaces(home)
    assert.throws(() => lock.tryAcquire(home), /旧手机服务/)
    publishPhoneCoordination(home, true)
    lock.tryAcquire(home).release()
    writeFileSync(join(home, 'agent-coordination-v1.json'), '{}')
    assert.throws(() => lock.tryAcquire(home), /旧手机服务/)
  }
)

test('A04 已有手机执行与桌面共用多根占用，状态未知后保持隔离', async (t) => {
  const { dir, root } = fixture(t)
  const other = join(dir, 'second')
  const child = join(root, 'src')
  mkdirSync(other)
  mkdirSync(child)
  const lock = phoneWorkspaces(dir)
  const first = lock.tryAcquire(child)
  const project = {
    id: 'workspace',
    name: '项目',
    fingerprint: '1'.repeat(64),
    roots: [root, other],
  }
  const ctx = {
    device: { ...device, remote: [project.fingerprint] },
    projects: [project],
    current: () => true,
    owner: 'owner',
    secret: 'device-key',
  }
  let executed = false
  const catalog = {
    executionTarget: async () => ({ cwd: root, projectId: project.id }),
    validateTarget: async () => {},
  }
  const tasks = new RemoteTasks(
    catalog,
    async () => {
      executed = true
      assert.equal(lock.tryAcquire(other), undefined)
      throw Object.assign(Error(), { code: 'delivery_unknown' })
    },
    '',
    '',
    undefined,
    phoneWorkspaces(dir)
  )
  const { epoch, remote } = tasks.state(ctx)
  const command = {
    op: 'submit',
    ts: Date.now(),
    epoch,
    text: '测试',
    project: remote[0],
    id: 'a'.repeat(32),
  }
  assert.deepEqual(await tasks.command(ctx, command), { error: 'busy' })
  assert.equal(executed, false)
  first.release()
  await tasks.command(ctx, command)
  await until(() => tasks.state(ctx).job?.error === 'delivery_unknown')
  assert.equal(executed, true)
  assert.equal(lock.tryAcquire(root), undefined)
  assert.equal(lock.tryAcquire(other), undefined)
  tasks.close()
})

const macHost = join(dir, 'mac-test.cjs')
const unix = { skip: process.platform === 'win32', timeout: 25000 }
async function phoneHost(t) {
  if (!existsSync(macHost)) {
    await build({
      entryPoints: ['src/pwa/mac.ts'],
      platform: 'node',
      target: 'node22',
      bundle: true,
      outfile: macHost,
      plugins: [
        {
          name: 'isolated-phone-host',
          setup(builder) {
            builder.onResolve(
              { filter: /^(\.\.\/mac-codex|\.\/dsh-mac|\.\/registry)$/ },
              (args) => {
                if (/\/pwa\/(mac|phone-service)\.ts$/.test(args.importer)) {
                  return { path: resolve('test/agent-phone-host-fixture.mjs') }
                }
              }
            )
          },
        },
      ],
    })
  }
  // Unix 套接字的长度有限，避免 macOS 默认临时路径过长。
  const home = mkdtempSync('/tmp/cowork-mac-')
  const folder = join(home, 'Library/Application Support/Agents CoWork PWA')
  mkdirSync(folder, { recursive: true })
  const state = { ...newKeys(), scope: { owner: '', projects: [] }, devices: [] }
  writeFileSync(join(folder, 'mac.json'), JSON.stringify(state))
  const children = []
  t.after(async () => {
    for (const { child, exited } of children) {
      if (child.exitCode === null && !child.signalCode) {
        child.kill('SIGTERM')
        await exited
      }
    }
    rmSync(home, { recursive: true, force: true })
  })
  function launch(mode, { ipc = true, pause = false, phone = true } = {}) {
    const child = spawn(process.execPath, [macHost, mode], {
      cwd: home,
      env: {
        HOME: home,
        ...(pause ? { PAUSE_START: '1' } : {}),
        ...(phone ? {} : { COWORK_AGENT_PHONE: '0' }),
      },
      stdio: ipc ? ['ignore', 'ignore', 'pipe', 'ipc'] : ['ignore', 'ignore', 'pipe'],
    })
    const marker = join(home, 'registered-' + child.pid)
    let error = ''
    child.stderr.on('data', (chunk) => {
      error += chunk
    })
    const exited = once(child, 'exit').then(([code]) => code)
    children.push({ child, exited })
    async function refused() {
      await until(() => child.exitCode !== null || existsSync(marker))
      assert.ok(!existsSync(marker), '冲突或失联的进程不能注册手机网关')
      assert.notEqual(await exited, 0)
    }
    async function connect(pair) {
      await until(() => {
        if (child.exitCode !== null) {
          throw Error(error)
        }
        return existsSync(marker)
      })
      return phoneClient(
        {
          publicKey: readFileSync(marker, 'utf8'),
          receive(body, tag) {
            return new Promise((resolve, reject) => {
              const receive = (msg) => {
                if (msg.result) {
                  child.off('message', receive)
                  resolve(msg.result)
                }
              }
              child.on('message', receive)
              child.send({ envelope: { body: body.toString(), tag } }, (err) => {
                if (err) {
                  reject(err)
                }
              })
            })
          },
        },
        state,
        pair
      )
    }
    return { child, exited, refused, connect }
  }
  return { home, folder, admin: new PhoneAdmin(folder), launch }
}

test('A04 Mac 托管宿主不能替换活跃旧服务的管理通道或绕过写入阻塞', unix, async (t) => {
  const { folder, home, launch } = await phoneHost(t)
  const server = createServer((socket) => socket.end()).listen(join(folder, 'admin.sock'))
  t.after(() => server.close())
  await once(server, 'listening')
  const lock = phoneWorkspaces(folder)
  assert.throws(() => lock.tryAcquire(home), /旧手机服务/)
  await launch('desktop').refused()
  assert.throws(() => lock.tryAcquire(home), /旧手机服务/)
  assert.equal(existsSync(join(folder, 'agent-coordination-v1.json')), false)
})

test('A04 崩溃残留套接字只由一个宿主接管，同名普通文件不被移除', unix, async (t) => {
  const folder = mkdtempSync('/tmp/cowork-socket-')
  const socket = join(folder, 'admin.sock')
  const servers = [createServer(), createServer()]
  t.after(() => {
    for (const server of servers) {
      server.close()
    }
    rmSync(folder, { recursive: true, force: true })
  })
  const crash = "require('node:net').createServer().listen(process.argv[1], () => process.exit())"
  const worker = spawn(process.execPath, ['-e', crash, socket])
  await once(worker, 'exit')
  assert.ok(existsSync(socket))
  const claims = await Promise.allSettled(servers.map((server) => bindPhoneAdmin(folder, server)))
  assert.equal(claims.filter((c) => c.status === 'fulfilled').length, 1)
  const owner = servers.find((server) => server.listening)
  owner.close()
  await once(owner, 'close')
  writeFileSync(socket, '原文件')
  await assert.rejects(bindPhoneAdmin(folder, owner), /无效的手机宿主/)
  assert.equal(readFileSync(socket, 'utf8'), '原文件')
})

test('U11 Mac 托管宿主在缺失 IPC 或初始化中失联时不降级成独立服务', unix, async (t) => {
  const { folder, launch } = await phoneHost(t)
  await launch('desktop', { ipc: false }).refused()
  const pending = launch('desktop', { pause: true })
  const [message] = await once(pending.child, 'message')
  assert.equal(message.starting, true)
  pending.child.disconnect()
  await pending.refused()
  assert.equal(existsSync(join(folder, 'admin.sock')), false)
})

test('U11 Mac 宿主加载配对配置失败时保留原文件，释放管理通道和桌面写入', unix, async (t) => {
  const { folder, home, launch } = await phoneHost(t)
  const config = join(folder, 'mac.json')
  writeFileSync(config, '{')
  await launch('desktop').refused()
  assert.equal(readFileSync(config, 'utf8'), '{')
  assert.equal(existsSync(join(folder, 'admin.sock')), false)
  phoneWorkspaces(folder).tryAcquire(home).release()
})

async function bindDevice(admin, send) {
  const invite = await admin.invite(false)
  const { code } = await send('begin', { invite: invite.code, kind: 'iPhone' })
  const { id, expires } = (await admin.read()).pending.find((item) => item.code === code)
  assert.ok(await admin.decide({ action: 'approve', code, id, expires }))
  assert.equal((await send('confirm', { code })).stage, 'bound')
  return (await admin.read()).devices.find((item) => item.id === id)
}

test('U08 项目模式通过加密配对通道逐次审批、续聊、隔离设备和撤权', unix, (t) =>
  phoneProject(t, { phoneHost, bindDevice, create, createCodexProgramAdapter, list })
)

test(
  'U08 Claude 本机网关通过加密配对通道委托，切换网关或凭据后旧授权和续聊失效',
  { skip: process.platform !== 'darwin' || process.arch !== 'arm64', timeout: 30000 },
  (t) => phoneClaude(t, { phoneHost, bindDevice, cipher, phoneWorkspaces, list })
)

if (process.env.COWORK_TEST_CLAUDE) {
  test('U11 Claude 原生 CLI 经加密配对和回环网关委托、续聊及换路由撤权', { timeout: 120000 }, (t) =>
    phoneClaude(
      t,
      { phoneHost, bindDevice, cipher, phoneWorkspaces, list },
      process.env.COWORK_TEST_CLAUDE
    )
  )
}

test('托管手机服务 · 群发权限跨重启保留，待领取消息在撤权后失效', unix, async (t) => {
  const { admin, launch } = await phoneHost(t)
  let ticket
  const dispatcher = phonePublisher(
    () => [{ id: 'b'.repeat(32), title: '周会' }],
    (key) => {
      ticket = key
    }
  )
  const { phones } = create(t, { publish: dispatcher.publish })
  const identity = phoneIdentity()
  const first = launch('desktop')
  phones.attach(first.child)
  const connect = await first.connect(identity)
  const { id, boundAt, pairing } = await bindDevice(admin, connect)
  const permission = { action: 'posting', id, boundAt, pairing }
  assert.ok((await admin.read()).postingAvailable)
  assert.ok(await admin.decide({ ...permission, allow: true }))
  const list = { action: 'destinations' }
  const { choices } = await connect('announce', list)
  first.child.disconnect()
  await first.exited
  const second = launch('desktop')
  phones.attach(second.child)
  const send = await second.connect(identity)
  assert.deepEqual((await send('announce', list)).choices, choices)
  const request = send('announce', {
    action: 'publish',
    body: '开会时间已调整',
    destination: choices[0].key,
    requestId: randomUUID(),
  })
  await until(() => ticket)
  const previous = (await admin.read()).devices[0].posting
  assert.ok(await admin.decide({ ...permission, allow: false, previous }))
  await until(async () => !(await admin.read()).devices[0].posting)
  assert.equal(dispatcher.take(ticket), undefined)
  assert.equal((await request).error, 'busy')
  assert.equal((await send('announce', list)).error, 'denied')
})

test('U11 真实托管进程通过配对通道收件，解绑撤销审批，同一设备重绑不继承授权', unix, async (t) => {
  const { admin, launch } = await phoneHost(t)
  const { phones, grant, runs } = create(t)
  const managed = launch('desktop')
  phones.attach(managed.child)
  const send = await managed.connect()
  const { id, boundAt } = await bindDevice(admin, send)
  const { targetId } = await grant('remote', 'execute', { id })
  const { epoch } = await send('agents', list)
  const ticket = randomUUID()
  const start = { ...list, action: 'start', epoch, ticket, targetId, text: '只应等待审批' }
  await send('agents', start)
  const { approvalId } = await until(async () => (await send('agents', list)).job?.approval)
  assert.ok(await admin.decide({ action: 'revoke', id, boundAt }))
  assert.equal((await send('agents', list)).stage, 'new')
  assert.equal((await phones.state()).devices.length, 0)
  const again = await bindDevice(admin, send)
  assert.equal(again.id, id)
  assert.deepEqual((await send('agents', list)).items, [])
  const stale = { ...list, action: 'decide', ticket, epoch, approvalId, allow: true }
  assert.equal((await send('agents', stale)).error, 'expired')
  assert.equal(runs.length, 0)
})

async function grantLegacy(admin, { id, boundAt }) {
  const fp = '1'.repeat(64)
  assert.ok(
    await admin.decide({
      action: 'dsh',
      id,
      boundAt,
      previous: { read: [], remote: [] },
      next: { read: [fp], remote: [fp] },
    })
  )
}

async function checkLegacyLock(send, home, folder) {
  const { epoch, remote } = await send('activity')
  const command = { id: 'a'.repeat(32), epoch, project: remote[0], text: '保留写入占用' }
  const lock = phoneWorkspaces(folder)
  const root = join(home, 'workspace')
  const sub = join(root, 'sub')
  mkdirSync(sub, { recursive: true })
  const held = lock.tryAcquire(sub)
  assert.equal((await send('submit', command)).error, 'busy')
  held.release()
  assert.equal((await send('submit', command)).job.state, 'starting')
  await until(async () => (await send('activity')).job?.state === 'running')
  assert.equal(lock.tryAcquire(sub), undefined)
  assert.equal(lock.tryAcquire(home), undefined)
  lock.tryAcquire(folder).release()
  await send('unlink')
  const lease = await until(() => lock.tryAcquire(sub))
  lease.release()
}

test('U12 托管服务关闭 Agent 接入仍可配对并执行原有任务，写入仍受桌面占用限制', unix, async (t) => {
  const { admin, launch, home, folder } = await phoneHost(t)
  const { phones } = create(t)
  const managed = launch('desktop', { phone: false })
  phones.attach(managed.child)
  const send = await managed.connect()
  const paired = await bindDevice(admin, send)
  assert.equal((await send('agents', list)).error, 'denied')
  assert.equal((await phones.state()).connected, false)
  await grantLegacy(admin, paired)
  await checkLegacyLock(send, home, folder)
})

test(
  'A04 独立宿主维持旧授权，与桌面跨进程互斥，解绑后旧授权不能因恢复旧配对而复活',
  unix,
  async (t) => {
    const { admin, launch, home, folder } = await phoneHost(t)
    const { phones, grant } = create(t)
    const identity = phoneIdentity()
    const managed = launch('desktop')
    phones.attach(managed.child)
    const first = await managed.connect(identity)
    const { id, boundAt } = await bindDevice(admin, first)
    await grant('remote', 'execute', { id })
    assert.equal((await first('agents', list)).items.length, 1)
    const config = join(folder, 'mac.json')
    const previous = readFileSync(config)
    managed.child.disconnect()
    await managed.exited
    const independent = launch('serve')
    const send = await independent.connect(identity)
    assert.equal((await send('status')).stage, 'bound')
    assert.equal((await send('agents', list)).error, 'denied')
    assert.equal((await phones.state()).connected, false)
    await grantLegacy(admin, { id, boundAt })
    await checkLegacyLock(send, home, folder)
    independent.child.kill('SIGTERM')
    await independent.exited
    const resumed = launch('desktop')
    phones.attach(resumed.child)
    const current = await resumed.connect(identity)
    assert.equal((await current('status')).stage, 'new')
    assert.equal((await phones.state()).devices.length, 0)
    resumed.child.disconnect()
    await resumed.exited
    // 模拟旧独立服务恢复了解绑前的备份。不恢复已从桌面删除的 Agent 权限。
    writeFileSync(config, previous)
    const restored = launch('desktop')
    phones.attach(restored.child)
    const afterRestore = await restored.connect(identity)
    assert.deepEqual((await afterRestore('agents', list)).items, [])
  }
)

test('手机群消息、历史和派单分离，私信和本机元数据不可见，撤权更新选择', async (t) => {
  let state
  const calls = []
  const forum = {
    audience: () => 'current',
    async call(cmd) {
      if (cmd.op === 'ask') {
        calls.push(cmd)
        return { id: randomUUID() }
      }
      return {
        view: {
          self: 'self',
          agents: [
            {
              device: 'self',
              ref: 'a'.repeat(32),
              name: '资料整理',
              enabled: true,
              ready: true,
              folder: 'LOCAL_ONLY',
            },
          ],
          posts: [],
        },
      }
    },
  }
  const dispatcher = phonePublisher(
    () => [
      { id: '4'.repeat(32), title: '群聊' },
      { id: '5'.repeat(32), title: '旧群' },
    ],
    () => assert.fail(),
    {
      legacySelf: (id) => (id.startsWith('5') ? 'self' : undefined),
      forum: () => forum,
      names: () =>
        new Map([
          ['self', '本机'],
          ['peer', '同伴'],
        ]),
      refresh: () => {},
      chat: () => [
        { type: 'chat', id: 'one', peer: 'peer', text: '[提醒 本机] 请查看', at: 3 },
        { type: 'chat', id: 'new', peer: 'peer', text: '后续信息 token=REDACTEDVALUE', at: 4 },
        { type: 'task', text: 'PRIVATE', result: 'PRIVATE', image: 'PRIVATE', at: 5 },
      ],
    }
  )
  const { dir, host } = create(t, { publish: dispatcher.publish })
  const service = await openPhoneService(
    '',
    '',
    undefined,
    () => {},
    (v) => {
      state = v
    },
    true,
    undefined,
    dir,
    host
  )
  t.after(() => service.close())
  const { link } = service
  const send = phoneClient(link, state)
  const { code } = await send('begin', { invite: link.invite().code })
  link.admin('approve', code)
  await send('confirm', { code })
  const { id, boundAt, pairing } = state.devices[0]
  const permit = (permission, allow = true) =>
    link.review({
      action: 'posting',
      permission,
      id,
      boundAt,
      pairing,
      allow,
      previous: state.devices[0][permission],
    })
  assert.equal(permit('dispatching').ok, false)
  assert.equal((await send('announce', { action: 'browse' })).error, 'denied')
  assert.ok(permit('reading').ok)
  const { groups } = await send('announce', { action: 'browse' })
  assert.equal(groups.length, 2)
  assert.equal(groups[0].mentionAt, 3)
  assert.equal(groups[0].latest.at, 4)
  assert.deepEqual(
    (await send('announce', { action: 'browse', search: 'REDACTEDVALUE' })).groups,
    []
  )
  const match = (await send('announce', { action: 'browse', search: '请查看' })).groups[0]
  assert.equal(match.latest.at, 4)
  assert.equal(match.match.at, 3)
  const destination = groups[0].key
  const read = () => send('announce', { action: 'history', destination })
  const { page } = await read()
  assert.equal(page.lines.length, 2)
  assert.ok(page.lines[1].mentioned)
  assert.equal(page.postKey, undefined)
  assert.deepEqual(page.agents, [])
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE|LOCAL_ONLY/)
  assert.ok(permit('dispatching').ok)
  const next = await read()
  assert.doesNotMatch(JSON.stringify(next), /PRIVATE|LOCAL_ONLY|REDACTEDVALUE/)
  assert.deepEqual(
    (await send('announce', { action: 'history', destination: groups[1].key })).page.agents,
    []
  )
  const dispatch = {
    action: 'dispatch',
    requestId: randomUUID(),
    destination,
    targets: [next.page.agents[0].key],
    body: '请核对',
  }
  assert.ok((await send('announce', dispatch)).accepted)
  await send('announce', dispatch)
  assert.equal(calls.length, 1)
  assert.ok(permit('reading', false).ok)
  assert.equal((await read()).error, 'denied')
  assert.equal((await send('announce', { ...dispatch, requestId: randomUUID() })).error, 'denied')
  assert.ok(permit('reading').ok)
  assert.equal((await read()).error, 'expired')
  assert.equal(calls.length, 1)
})
