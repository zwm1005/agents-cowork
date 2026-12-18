import test from 'node:test'
import assert from 'node:assert/strict'
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { build } from 'esbuild'

const bundle = await build({
  stdin: {
    contents:
      "export {browseDsh} from './src/dsh-browser';export * from './src/mobile/dsh-catalog';export * from './src/mobile/catalog'",
    resolveDir: process.cwd(),
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
})
const mod = { exports: {} }
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(
  mod,
  mod.exports,
  createRequire(import.meta.url)
)
const { DshCatalog, DshFeed, AccessLost, MissingThread, ActiveThread, dshProvider, reference } =
  mod.exports

const event = (type, data) => ({ type, data })
const human = (text, kind = 'user') =>
  event('user/message', { role: 'user', source: { kind }, content: [{ type: 'text', text }] })
const model = (text, extra = {}) =>
  event('assistant/message', {
    message: {
      role: 'assistant',
      source: { kind: 'model' },
      content: [
        { type: 'reasoning', text: 'PRIVATE' },
        { type: 'text', text },
        { type: 'tool-call', name: 'PRIVATE', arguments: 'PRIVATE' },
      ],
      ...extra,
    },
    stream: 'PRIVATE',
  })
const permissions = [
  event('permission/preset', { preset: 'workspace-write' }),
  event('sandbox/mode', { mode: 'workspace-write' }),
  event('approval/policy', { policy: 'ask' }),
]
function turn(turn) {
  return [
    event('turn/start', { turn }),
    human('私人上下文 PRIVATE', 'runtime-context'),
    human('提问' + turn),
    model('回复' + turn),
    event('turn/end', { turn }),
  ]
}

const frame = (...rows) => zstdCompressSync(rows.map((r) => JSON.stringify(r) + '\n').join(''))
const key = 'phone-specific'
async function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-dsh-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const home = join(base, '.dsh')
  const cwd = join(base, '项目')
  const other = join(cwd, 'nested')
  mkdirSync(other, { recursive: true })
  mkdirSync(join(home, 'storages'), { recursive: true })
  const creds = join(home, '.credentials.yaml')
  const login = (v) =>
    writeFileSync(
      creds,
      'version: 1\nrecords:\n  dummy:\n    kind: grant\n    payload:\n      secret: ' +
        v +
        '\nrefs:\n  DEEPSEEK_API_KEY: dummy\n',
      { mode: 0o600 }
    )
  login('fixture-1')
  const ws = {
    unit: { name: 'workspace', version: 2 },
    global: { workspaceIds: ['a', 'b'], archivedSessionIds: [] },
    tables: {
      workspaces: {
        a: { path: cwd, title: '主目录', sessionIds: ['one'] },
        b: { path: other, title: '子目录', sessionIds: ['two'] },
      },
    },
  }
  const save = () => writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify(ws))
  save()
  const file = (id, bucket = 'bucket') =>
    join(home, 'sessions', bucket, id, 'session.v4.jsonl.zstd')
  function write(id, rows = [...permissions, ...turn(1)], extra = {}, bucket) {
    const path = file(id, bucket)
    mkdirSync(dirname(path), { recursive: true })
    const header = {
      type: 'session',
      id,
      cwd,
      version: 4,
      createdAt: 1735000000000,
      isSeeded: false,
      delegationDepth: 0,
      ...extra,
    }
    writeFileSync(path, Buffer.concat([frame(header), ...rows.map((row) => frame(row))]))
    return path
  }
  write('one')
  write('two', undefined, { cwd: other })
  const catalog = new DshCatalog(home)
  const { owner, projects } = await catalog.list()
  const scope = { owner, projects: [projects[0].fingerprint] }
  const id = reference(key, 'dsh:a')
  const thread = reference(key, 'dsh:a', 'one')
  return { catalog, scope, ws, save, file, write, cwd, other, home, creds, login, id, thread }
}

test('DeepSeek 目录 · 工作区和设备引用隔离，密钥变化、目录被替换后立即失效', async (t) => {
  const { catalog, scope, login, home, id, thread, cwd, other, creds } = await fixture(t)
  assert.equal(dshProvider(home), 'deepseek-official')
  const view = await catalog.snapshot(scope, key)
  assert.equal(view.partial, false)
  assert.deepEqual(
    view.projects.map((p) => p.name),
    ['主目录']
  )
  assert.deepEqual(
    view.threads.map((p) => p.title),
    ['提问1']
  )
  assert.equal(view.threads[0].id, thread)
  const project = (await catalog.list(scope)).projects[0]
  assert.match(project.fingerprint, /^[0-9a-f]{64}$/)
  assert.equal(project.provider, 'dsh')
  assert.deepEqual(await catalog.executionTarget(scope, key, id), {
    projectId: 'dsh:a',
    cwd,
    threadId: undefined,
    legacy: false,
  })
  await assert.rejects(catalog.executionTarget(scope, 'other', id), AccessLost)
  await assert.rejects(catalog.validateTarget(scope, 'dsh:a', other), AccessLost)
  await assert.rejects(catalog.history(scope, key, id, 'one'), MissingThread)
  await assert.rejects(
    catalog.history(scope, key, id, reference(key, 'dsh:a', 'two')),
    MissingThread
  )
  login('fixture-2')
  assert.notEqual((await catalog.list()).projects[0].fingerprint, project.fingerprint)
  await assert.rejects(catalog.history(scope, key, id, thread), AccessLost)
  login('fixture-1')
  renameSync(cwd, cwd + '.old')
  mkdirSync(cwd)
  await assert.rejects(catalog.validateTarget(scope, 'dsh:a', cwd), AccessLost)
  rmSync(creds)
  await assert.rejects(catalog.list(), AccessLost)
})

test('DeepSeek 目录 · 多帧 5 轮分页、追加内容和归档后重新校验', async (t) => {
  const { catalog, scope, file, write, save, ws, id, thread } = await fixture(t)
  const rows = Array.from({ length: 7 }, (_, i) => turn(i + 1)).flat()
  write('one', [...permissions, ...rows, event('session/title', { title: '标题 token=PRIVATE' })])
  const page = await catalog.history(scope, key, id, thread)
  assert.equal(page.turns.length, 5)
  assert.deepEqual(
    page.turns.map((r) => r.messages[0].text),
    ['提问3', '提问4', '提问5', '提问6', '提问7']
  )
  assert.equal(page.turns[0].id, reference(key, 'one', '3'))
  appendFileSync(file('one'), frame(...turn(8)))
  const prior = await catalog.history(scope, key, id, thread, page.next)
  assert.equal(prior.next, null)
  assert.deepEqual(
    prior.turns.map((r) => r.messages[1].text),
    ['回复1', '回复2']
  )
  assert.doesNotMatch(
    JSON.stringify([page, prior, await catalog.snapshot(scope, key)]),
    /PRIVATE|fixture-1/
  )
  await assert.rejects(catalog.history(scope, key, id, thread, 'badcursor'), MissingThread)
  ws.global.archivedSessionIds = ['one']
  save()
  assert.equal((await catalog.snapshot(scope, key)).threads.length, 0)
  await assert.rejects(catalog.history(scope, key, id, thread, page.next), MissingThread)
})

test('DeepSeek 目录 · 排除转存子任务、跨目录、脱离工作区、重复、软链接和非法头部', async (t) => {
  const { catalog, scope, cwd, other, write, file, ws, save, id, thread } = await fixture(t)
  write('detached')
  write('other', undefined, { cwd: other })
  write('sub', undefined, { delegationDepth: 1 })
  write('seed', undefined, { isSeeded: true })
  write('wrong', undefined, { id: 'one' })
  write('one', undefined, {}, 'duplicate')
  const linked = file('linked')
  mkdirSync(dirname(linked), { recursive: true })
  symlinkSync(file('detached'), linked)
  const sessions = ws.tables.workspaces.a.sessionIds
  sessions.push('sub', 'seed', 'other', 'linked', 'wrong')
  save()
  assert.deepEqual((await catalog.snapshot(scope, key)).threads, [])
  await assert.rejects(catalog.history(scope, key, id, thread), MissingThread)
  const alias = cwd + '-symlink'
  symlinkSync(cwd, alias)
  ws.tables.workspaces.a.path = alias
  save()
  await assert.rejects(catalog.snapshot(scope, key), AccessLost)
  assert.deepEqual((await catalog.list()).unavailable, ['主目录'])
})

test('DeepSeek 目录 · 等待新建 SDK 会话的多段落盘，归档和取消后停止等待', async (t) => {
  const { catalog, scope, cwd, write, id, file, ws, save } = await fixture(t)
  const sdk = 'cowork-' + randomUUID()
  write(sdk, [])
  const controller = new AbortController()
  const ready = catalog.validateTarget(scope, 'dsh:a', cwd, sdk, controller.signal)
  appendFileSync(file(sdk), frame(...permissions, ...turn(1)))
  await ready
  const ref = reference(key, 'dsh:a', sdk)
  assert.ok((await catalog.snapshot(scope, key)).threads.some((t) => t.id === ref))
  assert.equal((await catalog.executionTarget(scope, key, id, ref)).threadId, sdk)
  const pending = catalog.validateTarget(
    scope,
    'dsh:a',
    cwd,
    'cowork-' + randomUUID(),
    controller.signal
  )
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  ws.global.archivedSessionIds.push(sdk)
  save()
  await assert.rejects(catalog.validateTarget(scope, 'dsh:a', cwd, sdk), MissingThread)
})

test('DeepSeek 目录 · 拒绝占用和不安全权限的续聊，不影响历史阅读', async (t) => {
  const { catalog, scope, write, file, id, thread, cwd } = await fixture(t)
  const start = () => catalog.executionTarget(scope, key, id, thread)
  const unsafe = () => assert.rejects(start(), { code: 'unsafe' })
  assert.equal((await start()).threadId, 'one')
  write('one', [...permissions, event('turn/start', { turn: 1 })])
  await assert.rejects(start(), ActiveThread)
  write('one', [...permissions, ...turn(1), event('approval/policy', { policy: 'never' })])
  await unsafe()
  assert.equal((await catalog.history(scope, key, id, thread)).turns.length, 1)
  write('one', [...permissions, ...turn(1), event('sandbox/mode', { mode: 'danger-full-access' })])
  await unsafe()
  await assert.rejects(catalog.validateTarget(scope, 'dsh:a', cwd, 'one'), { code: 'unsafe' })
  write('one', [...permissions, ...turn(1), event('session/working-directory', { cwd })])
  await unsafe()
  write('one', turn(1))
  await unsafe()
  if (existsSync('/usr/sbin/lsof')) {
    write('one')
    const lock = openSync(join(dirname(file('one')), 'session.lock'), 'w')
    try {
      await assert.rejects(start(), ActiveThread)
    } finally {
      closeSync(lock)
    }
    assert.equal((await start()).threadId, 'one')
  }
})

test('DeepSeek 内容 · 仅展示用户和模型正文、允许的操作摘要，屏蔽伪装用户输入和敏感载荷', () => {
  const feed = new DshFeed()
  for (const kind of [
    'tool-jobs',
    'skill-catalog',
    'runtime-context',
    'user-approval',
    'subagent-settled',
  ]) {
    feed.update(human('PRIVATE', kind))
  }
  const hidden = human('PRIVATE')
  hidden.data.moderation = { display: { mode: 'hide' } }
  feed.update(hidden)
  feed.update(human('需求 token=PRIVATE'))
  feed.update(model('PRIVATE', { source: { kind: 'tool' } }))
  feed.update(model('PRIVATE', { moderation: { display: { mode: 'hide' } } }))
  feed.update(
    event('tool/call', {
      callId: 'cmd',
      name: 'bash',
      arguments: JSON.stringify({ command: 'git status -- PRIVATE' }),
    })
  )
  assert.equal(feed.messages().at(-1).activity.state, 'running')
  feed.update(
    event('tool/result', {
      message: { role: 'tool', toolCallId: 'cmd', isError: false, content: 'PRIVATE' },
    })
  )
  feed.update(
    event('tool/call', {
      callId: 'edit',
      name: 'edit',
      arguments: JSON.stringify({ file_path: '/PRIVATE/a.ts', old_string: 'PRIVATE' }),
    })
  )
  feed.update(
    event('tool/result', { message: { role: 'tool', toolCallId: 'edit', isError: true } })
  )
  feed.update(event('tool/call', { callId: 'denied', name: 'write', arguments: '{}' }))
  feed.update(event('approval/asked', { id: 'question', callId: 'denied' }))
  feed.update(event('approval/decided', { id: 'question', outcome: 'rejected' }))
  feed.update(
    event('tool/result', { message: { role: 'tool', toolCallId: 'denied', isError: true } })
  )
  feed.update(model('结论'))
  const messages = feed.messages()
  assert.doesNotMatch(JSON.stringify(messages), /PRIVATE/)
  assert.equal(messages.length, 5)
  assert.match(messages[1].text, /git status/)
  assert.equal(messages[1].activity.state, 'completed')
  assert.equal(messages[2].activity.state, 'failed')
  assert.equal(messages[3].activity.state, 'declined')
  assert.equal(messages[4].text, '结论')
  feed.update(event('tool/call', { callId: 'ls', name: 'list_files', arguments: '{}' }))
  assert.match(feed.messages().at(-1).text, /文件列表/)
})

test('DeepSeek Windows · 本机预览按群、目录和凭据隔离，不能代入文件路径', async (t) => {
  const { catalog, cwd, login } = await fixture(t)
  const query = (q) =>
    mod.exports.browseDsh({ room: 'a'.repeat(32), ...q }, 'local-only', async () => ({ catalog }))
  const view = await query({ action: 'projects' })
  assert.equal(view.kind, 'projects')
  const project = view.projects.find((p) => p.path === cwd).id
  assert.deepEqual(await query({ action: 'select', project }), { kind: 'select', path: cwd })
  assert.equal((await query({ action: 'select', project: cwd })).kind, 'error')
  assert.equal((await query({ action: 'select', room: 'b'.repeat(32), project })).kind, 'error')
  const threads = await query({ action: 'threads', project })
  assert.equal(threads.threads.length, 1)
  const page = await query({ action: 'history', project, thread: threads.threads[0].id })
  assert.equal(page.kind, 'history')
  assert.ok(page.messages.length >= 2)
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE|credentials\.yaml/)
  login('updated')
  assert.equal((await query({ action: 'threads', project })).kind, 'error')
})
