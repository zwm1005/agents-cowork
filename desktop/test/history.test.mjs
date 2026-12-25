import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const output = await build({
  stdin: {
    contents:
      "export {History} from './src/history';export {AutoClient} from './src/auto-client';export {threadChanged} from './src/app-runner';export {Outbox} from './src/outbox'; export {assignment} from './src/dispatch'",
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
})
const { History, AutoClient, Outbox, threadChanged, assignment } = await import(
  'data:text/javascript;base64,' + Buffer.from(output.outputFiles[0].contents).toString('base64')
)
const vault = () => ({ seal: (text) => Buffer.from(text), open: (b) => b.toString() })
const row = {
  id: 'a'.repeat(32),
  peer: 'A1111111',
  type: 'task',
  project: 'orders-demo',
  at: Date.now(),
  text: '请核对支付',
  mine: false,
  channel: 'connection1',
}
test('持久化 · 中断任务转为人工，旧连接凭据失效，历史跨群隔离，重复编号拒绝换内容', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cw-history-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'test.sqlite')
  let h = new History(file, vault)
  h.write('room', [{ ...row, accepted: true, automation: 'running' }])
  h.close()
  h = new History(file, vault)
  t.after(() => h.close())
  const [saved] = h.read('room')
  assert.equal(saved.automation, 'manual')
  assert.equal(saved.accepted, false)
  assert.equal(saved.channel, undefined)
  assert.equal(h.read('other').length, 0)
  assert.throws(() => h.write('room', [{ ...row, text: '冲突' }]))
  assert.throws(() => h.write('room', [{ ...row, peer: 'A2222222' }]))
  h.write('room', [{ ...saved, result: '核对完毕' }])
  assert.throws(() => h.write('room', [{ ...saved, result: '修改的回复' }]))
  assert.equal(h.read('room')[0].result, '核对完毕')
  h.forget('room')
  assert.equal(h.read('room').length, 0)
})
test('会话 · 原线程通知仅一次，工具无法指定线程，授权失效及私下追加的轮次拒绝恢复', (t) => {
  const h = new History(':memory:', vault)
  t.after(() => h.close())
  const id = randomUUID()
  const source = { ...row, mine: true, viaCodex: true }
  h.write('room', [source], () => id)
  h.write('room', [{ ...source, result: '好了' }], () => randomUUID())
  assert.equal(h.takeNotice('other', row.id), undefined)
  assert.equal(h.takeNotice('room', row.id), id)
  assert.equal(h.takeNotice('room', row.id), undefined)
  const target = { device: row.peer, root: '/demo', threadId: id, turnId: randomUUID() }
  h.bind('room', row.id, target)
  assert.deepEqual(h.binding('room', row.id), target)
  assert.equal(threadChanged(target, id, { id: target.turnId, status: 'completed' }), false)
  assert.equal(threadChanged(target, id, { id: randomUUID(), status: 'completed' }), true)
  assert.equal(threadChanged(target, id, undefined), true)
  assert.equal(threadChanged(target, id, { id: target.turnId, status: 'inProgress' }), true)
  h.invalidate('room', [row.peer])
  assert.equal(h.binding('room', row.id), undefined)
  const data = {
    ticket: row.id,
    project: row.project,
    device: row.peer,
    text: '追问一句',
    replyTo: 'b'.repeat(32),
  }
  assert(assignment.safeParse(data).success)
  assert(!assignment.safeParse({ ...data, originThread: id }).success)
})
test('待送达 · 重启只补发未确认结果，重复刷新不连发，撤销授权后停止', () => {
  const sent = []
  let channel = 'second'
  const group = {
    project: row.project,
    channel: () => channel,
    send: (device, m) => sent.push({ device, ...m }),
  }
  const client = new AutoClient({ runAuto: () => assert.fail('禁止再次执行') }, group, () => {})
  client.policy('room', [row.peer])
  client.restore([
    { ...row, result: '已生成', automation: 'ready' },
    { ...row, id: 'b'.repeat(32), result: '已确认', reported: true },
    { ...row, id: 'c'.repeat(32), result: '已取消', cancelled: true },
  ])
  client.flush()
  client.flush()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].text, '已生成')
  channel = 'third'
  client.flush()
  assert.equal(sent.length, 2)
  client.policy('room', [])
  client.policy('room', [row.peer])
  channel = 'fourth'
  client.flush()
  assert.equal(sent.length, 2)
  const outgoing = new Outbox(group, () => {})
  const packet = { ...row, mine: true, replyTo: 'b'.repeat(32), threadId: 'private' }
  outgoing.flush([packet])
  outgoing.flush([packet])
  assert.equal(sent.length, 3)
  assert.equal(sent.at(-1).replyTo, packet.replyTo)
  assert(!('threadId' in sent.at(-1)))
  channel = 'fifth'
  outgoing.flush([
    { ...packet, ack: true },
    { ...packet, cancelled: true },
  ])
  assert.equal(sent.length, 3)
})

test('追问 · 重启保留原题与最近五轮，屏蔽凭据，按群、设备、项目、权限和助手隔离', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cw-follow-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'test.sqlite')
  let h = new History(file, vault)
  const grant = { root, local: false }
  const base = { room: 'room', project: row.project, device: row.peer }
  const id = (n) => n.toString(16).repeat(32)
  for (let n = 1; n <= 8; n++) {
    const item = {
      ...row,
      id: id(n),
      text: n === 1 ? '原问题 token=PRIVATE_VALUE' : '补充' + n,
      ...(n === 1 ? {} : { replyTo: id(n - 1) }),
      result: n === 8 ? '请补充 · 目标日期？' : '回复' + n,
    }
    h.write('room', [item])
    h.remember({ ...base, ...item }, grant)
  }
  h.write('room', [{ ...row, id: id(10), text: '无关对话', result: '其他内容' }])
  h.close()
  h = new History(file, vault)
  t.after(() => h.close())
  const q = { ...base, id: id(9), replyTo: id(8), text: '今天' }
  const ctx = h.conversation(q, grant)
  assert.deepEqual(
    ctx.turns.map((t) => t.question),
    ['原问题 token=[凭据1]', '补充4', '补充5', '补充6', '补充7', '补充8']
  )
  assert.equal(ctx.turns.at(-1).reply, '请补充 · 目标日期？')
  for (const patch of [
    { room: 'other' },
    { project: 'other' },
    { device: 'A2222222' },
    { replyTo: id(10) },
    { id: id(8) },
  ]) {
    assert.equal(h.conversation({ ...q, ...patch }, grant), undefined)
  }
  for (const patch of [{ root: '/other' }, { local: true }, { dshFingerprint: 'mismatch' }]) {
    assert.equal(h.conversation(q, { ...grant, ...patch }), undefined)
  }
  h.invalidate('room', [row.peer])
  assert.equal(h.conversation(q, grant), undefined)
})

test('追问 · 引用旧答复时续接同一问题的最新授权轮次，保留原引用和会话保护', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cw-resume-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'test.sqlite')
  let h = new History(file, vault)
  const grant = { root, local: true }
  const base = { room: 'room', project: row.project, device: row.peer }
  const threadId = randomUUID()
  const id = (n) => n.toString(16).repeat(32)
  const save = (n, parent, thread = threadId) => {
    const item = {
      ...row,
      id: id(n),
      text: '问题' + n,
      result: '答复' + n,
      threadId: thread,
      ...(parent ? { replyTo: id(parent) } : {}),
    }
    const target = { threadId: thread, turnId: randomUUID() }
    h.write(base.room, [item])
    h.remember({ ...base, ...item }, grant, target)
    return target
  }
  const original = save(1)
  const latest = save(2, 1)
  save(3, undefined, randomUUID())
  h.close()
  h = new History(file, vault)
  t.after(() => h.close())
  const follow = (n, parent) =>
    h.conversation({ ...base, id: id(n), text: '再核实', replyTo: id(parent) }, grant)
  const context = follow(4, 1)
  assert.deepEqual(context.resume, latest)
  assert.deepEqual(
    context.turns.map((turn) => turn.reply),
    ['答复1', '答复2']
  )
  assert.equal(h.binding(base.room, id(1)).resume.turnId, original.turnId)
  const last = { id: latest.turnId, status: 'completed' }
  assert.equal(threadChanged(context.resume, threadId, last), false)
  assert.equal(threadChanged(context.resume, threadId, { ...last, id: randomUUID() }), true)
  assert.equal(threadChanged(context.resume, threadId, { ...last, status: 'inProgress' }), true)
  assert.equal(threadChanged(context.resume, randomUUID(), last), true)
  const third = save(4, 1)
  assert.equal(h.get(base.room, id(4)).replyTo, id(1))
  for (const parent of [1, 2, 4]) {
    const next = follow(5, parent)
    assert.deepEqual(next.resume, third)
    assert.deepEqual(
      next.turns.map((turn) => turn.reply),
      ['答复1', '答复2', '答复4']
    )
  }
  for (let n = 5; n <= 9; n++) {
    save(n, 1)
  }
  assert.deepEqual(
    follow(10, 1).turns.map((turn) => turn.reply),
    ['答复1', '答复5', '答复6', '答复7', '答复8', '答复9']
  )
  h.invalidate(base.room, [row.peer])
  assert.equal(follow(10, 1), undefined)
})

test('追问 · 保留建线程前的澄清，只续接原问题的同一线程，拒绝已撤销的轮次', (t) => {
  const h = new History(':memory:', vault)
  t.after(() => h.close())
  const grant = { root: '/demo', local: true }
  const base = { room: 'room', project: row.project, device: row.peer }
  const threadId = randomUUID()
  const id = (n) => String(n).repeat(32)
  const answer = (n, parent, thread) => {
    const item = {
      ...row,
      id: id(n),
      replyTo: parent && id(parent),
      threadId: thread,
      result: thread ? '答复' + n : '请补充 · 问题' + n,
    }
    h.write(base.room, [item])
    h.remember({ ...base, ...item }, grant, thread && { threadId: thread, turnId: randomUUID() })
    return item
  }
  answer(1)
  answer(2, 1)
  answer(3, 2, threadId)
  const latest = answer(4, 3, threadId)
  answer(5, 2, randomUUID())
  answer(6, undefined, threadId)
  const q = { ...base, id: id(7), text: '继续', replyTo: id(3) }
  const context = h.conversation(q, grant)
  assert.deepEqual(context.resume, h.binding(base.room, latest.id).resume)
  assert.deepEqual(
    context.turns.map((turn) => turn.reply),
    ['请补充 · 问题1', '请补充 · 问题2', '答复3', '答复4']
  )
  h.write(base.room, [{ ...latest, cancelled: true }])
  assert.equal(h.conversation(q, grant), undefined)
})

test('追问 · 兼容旧版 Codex 线程，拒绝已取消和未绑定的人工回复', (t) => {
  const h = new History(':memory:', vault)
  t.after(() => h.close())
  const grant = { root: '/demo', local: true }
  const q = {
    room: 'room',
    id: 'b'.repeat(32),
    replyTo: row.id,
    device: row.peer,
    project: row.project,
  }
  const target = {
    root: grant.root,
    device: row.peer,
    threadId: randomUUID(),
    turnId: randomUUID(),
  }
  const item = { ...row, threadId: target.threadId, result: '上次答复' }
  h.write('room', [item])
  assert.equal(h.conversation(q, grant), undefined)
  h.bind('room', row.id, target)
  assert.equal(h.conversation(q, grant).resume.turnId, target.turnId)
  assert.equal(h.conversation(q, { ...grant, local: false }), undefined)
  h.write('room', [{ ...item, cancelled: true }])
  assert.equal(h.conversation(q, grant), undefined)
})

test('新消息提醒 · 群聊、私信、任务与回复首次收到时提醒，重放、示例和自己发送的不提醒', (t) => {
  const h = new History(':memory:', vault)
  t.after(() => h.close())
  const put = (item) => h.write('room', [item])
  assert.deepEqual(put(row), [{ peer: row.peer, key: 'message-' + row.id, title: '收到新任务' }])
  assert.deepEqual(put({ ...row, accepted: true }), [])
  assert.deepEqual(put({ ...row, result: '完成' }), [])
  const outgoing = { ...row, id: 'b'.repeat(32), mine: true }
  assert.deepEqual(put(outgoing), [])
  assert.deepEqual(put({ ...outgoing, ack: true }), [])
  const response = { ...outgoing, result: '已回复 · 个人私信正文' }
  assert.deepEqual(put(response), [
    { peer: row.peer, key: 'reply-' + outgoing.id, title: '收到新回复' },
  ])
  assert.deepEqual(put(response), [])
  const group = { ...row, type: 'chat', id: 'c'.repeat(32) }
  const dm = { ...row, hint: 'chat', id: 'd'.repeat(32) }
  assert.deepEqual(put(group), [
    { peer: row.peer, key: 'message-' + group.id, title: '收到群消息' },
  ])
  assert.deepEqual(put(group), [])
  assert.deepEqual(put(dm), [{ peer: row.peer, key: 'message-' + dm.id, title: '收到新私信' }])
  assert.deepEqual(put({ ...dm, intent: 'chat' }), [])
  assert.deepEqual(put({ ...group, id: '2'.repeat(32), mine: true }), [])
  assert.deepEqual(put({ ...group, id: '3'.repeat(32), restored: true }), [])
  assert.deepEqual(put({ ...row, id: '4'.repeat(32), sample: true }), [])
  assert.deepEqual(put({ ...row, restored: true, id: 'e'.repeat(32) }), [])
  const ask = { ...outgoing, id: 'f'.repeat(32) }
  put(ask)
  assert.equal(put({ ...ask, result: '请补充 · 哪个日期？' })[0].title, '需要你补充信息')
  assert.deepEqual(put({ ...ask, result: '请补充 · 哪个日期？' }), [])
  const followUp = { ...row, id: '1'.repeat(32), replyTo: row.id, hint: 'chat' }
  assert.deepEqual(put(followUp), [
    { peer: row.peer, key: 'message-' + followUp.id, title: '收到新的补充或追问' },
  ])
  assert.deepEqual(put(followUp), [])
})

test('群提醒仅匹配被选中的完整昵称，私信和普通群消息保持原提醒', (t) => {
  const h = new History(':memory:', vault)
  t.after(() => h.close())
  const msg = { ...row, type: 'chat', text: '[提醒 小甲、乙] 请查看' }
  const title = (room, name, item = msg) =>
    h.write(room, [item], undefined, undefined, name)[0]?.title
  assert.equal(title('one', '乙'), '有人在群里提醒你')
  assert.equal(title('one', '乙'), undefined)
  assert.equal(title('two', '甲'), '收到群消息')
  assert.equal(title('four', '乙', { ...msg, text: '[提醒 小甲、乙]' }), '有人在群里提醒你')
  assert.equal(title('three', '小甲', { ...row, hint: 'chat', text: msg.text }), '收到新私信')
})
