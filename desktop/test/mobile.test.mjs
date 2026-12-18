import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { build } from 'esbuild'

const bundle = await build({
  stdin: {
    contents: "export * from './src/mobile/catalog'",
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
const { Catalog, AccessLost, MissingThread, messages } = mod.exports

function example() {
  const path = realpathSync('.')
  const row = { id: 'one', cwd: path, name: '明确归属', projectId: 'p', updatedAt: 100 }
  const old = { ...row, id: 'two', name: '历史归属', projectId: null }
  const local = {
    owner: 'owner',
    complete: true,
    projectByThread: new Map([
      ['two', 'p'],
      ['conflict', 'other'],
    ]),
    excluded: new Set(['removed']),
  }
  const calls = []
  const ctx = { user: 'alice', meta: old }
  const rpc = async (method, params) => {
    calls.push([method, params])
    switch (method) {
      case 'account/read':
        return {
          account: { type: 'chatgpt' },
          userId: ctx.user,
          workspaceRouting: { chatgptAccountId: 'tenant' },
        }
      case 'project/list':
        return params.cursor
          ? { data: [{ id: 'empty', name: 'project', roots: [{ path }] }] }
          : { data: [{ id: 'p', name: 'project', roots: [{ path }] }], nextCursor: 'next' }
      case 'thread/list':
        assert.equal(params.currentAccountOnly, true)
        if (params.archived === true && ctx.rows) {
          return { data: ctx.archived ?? [] }
        }
        assert.equal(params.archived, false)
        if (params.includedThreadIds) {
          assert.ok(params.includedThreadIds.length <= 100)
          return { data: ctx.rows ?? [old, row] }
        }
        return {
          data:
            params.projectId === 'p'
              ? [
                  row,
                  { ...row, id: 'subdir', cwd: path + '/test' },
                  { ...row, id: 'conflict' },
                  { ...row, id: 'removed' },
                  { ...row, id: 'wrong', projectId: 'other' },
                  { ...row, id: 'unknown', projectId: null },
                ]
              : [],
        }
      case 'thread/read':
        assert.equal(params.includeTurns, false)
        return { thread: ctx.meta }
      case 'thread/turns/list':
        return {
          data: [{ id: 'turn', items: [{ type: 'agentMessage', text: 'done' }] }],
          nextCursor: 'internal',
        }
      default:
        assert.fail('Unexpected RPC ' + method)
    }
  }
  return { catalog: new Catalog(path, rpc, () => local), ctx, calls, local }
}

test('个人工作区 · 桌面顺序、同名空项目、旧归属分批去重、排除冲突与嵌套目录', async () => {
  const { catalog, calls, local } = example()
  for (let i = 0; i < 205; i++) {
    local.projectByThread.set(randomUUID(), 'p')
  }
  const list = await catalog.list()
  const scope = { owner: list.owner, projects: list.projects.map((p) => p.fingerprint) }
  const snap = await catalog.snapshot(scope, 'key')
  assert.equal(snap.projects.length, 2)
  assert.deepEqual(
    snap.threads.map((t) => t.title),
    ['明确归属', '历史归属']
  )
  assert.ok(snap.threads.every((t) => t.project === snap.projects[0].id))
  assert.ok(!JSON.stringify(snap).includes(process.cwd()))
  assert.equal(calls.filter(([_, p]) => p.includedThreadIds).length, 3)
})

test('个人工作区 · 越权引用、目录变更、账号变更均拒绝，历史仅按已验证的线程读取', async () => {
  const { catalog, ctx } = example()
  const list = await catalog.list()
  const scope = { owner: list.owner, projects: [list.projects[0].fingerprint] }
  const snap = await catalog.snapshot(scope, 'key')
  const t = snap.threads[1]
  await assert.rejects(catalog.history(scope, 'key', 'other', t.id), MissingThread)
  await assert.rejects(catalog.history(scope, 'key', t.project, 'other'), MissingThread)
  const history = await catalog.history(scope, 'key', t.project, t.id)
  assert.equal(history.turns[0].messages[0].text, 'done')
  ctx.meta = { ...ctx.meta, cwd: '/tmp' }
  await assert.rejects(catalog.history(scope, 'key', t.project, t.id), MissingThread)
  ctx.user = 'bob'
  await assert.rejects(catalog.snapshot(scope, 'key'), AccessLost)
})

test('个人会话 · 排除工具、思考、图片和隐藏回复，遮蔽常见凭据并标注截断', () => {
  const result = messages([
    {
      type: 'userMessage',
      content: [
        { type: 'text', text: 'token=PRIVATE' },
        { type: 'image', url: 'PRIVATE' },
      ],
    },
    { type: 'commandExecution', output: 'PRIVATE' },
    { type: 'reasoning', text: 'PRIVATE' },
    { type: 'agentMessage', text: 'PRIVATE', moderation: { display: { mode: 'hide' } } },
    { type: 'agentMessage', text: 'A'.repeat(26000) },
  ])
  assert.equal(result.length, 2)
  assert.ok(!JSON.stringify(result).includes('PRIVATE'))
  assert.match(result[1].text, /截断/)
})

test('手机会话 · 新建只用本机根目录，续聊核对归属及活动轮次', async () => {
  const { catalog, ctx, local } = example()
  const list = await catalog.list()
  const scope = { owner: list.owner, projects: [list.projects[0].fingerprint] }
  const snap = await catalog.snapshot(scope, 'key')
  const t = snap.threads[1]
  const target = await catalog.executionTarget(scope, 'key', t.project)
  assert.equal(target.cwd, realpathSync('.'))
  assert.equal(target.threadId, undefined)
  const resume = await catalog.executionTarget(scope, 'key', t.project, t.id)
  assert.equal(resume.threadId, 'two')
  assert.equal(resume.legacy, true)
  await assert.rejects(catalog.executionTarget(scope, 'other-key', t.project), AccessLost)
  await assert.rejects(catalog.executionTarget(scope, 'key', t.project, 'two'), MissingThread)
  ctx.meta = { ...ctx.meta, status: { type: 'active' } }
  await assert.rejects(catalog.executionTarget(scope, 'key', t.project, t.id))
  await catalog.validateTarget(scope, resume.projectId, resume.cwd, resume.threadId)
  local.excluded.add('two')
  await assert.rejects(
    catalog.validateTarget(scope, resume.projectId, resume.cwd, resume.threadId),
    MissingThread
  )
})

test('新建会话等待索引 · 仅新建且空结果可以重试，已归档、迁出、续聊和取消立即终止', async () => {
  const { catalog, ctx, local, calls } = example()
  const list = await catalog.list()
  const scope = { owner: list.owner, projects: [list.projects[0].fingerprint] }
  const signal = AbortSignal.timeout(2000)
  const verify = (sig) => catalog.validateTarget(scope, 'p', realpathSync('.'), 'new', sig)
  ctx.rows = []
  await assert.rejects(verify(), MissingThread)
  ctx.archived = [{ id: 'new' }]
  await assert.rejects(verify(signal), MissingThread)
  ctx.archived = []
  local.excluded.add('new')
  await assert.rejects(verify(signal), MissingThread)
  local.excluded.delete('new')
  ctx.rows = [{ id: 'new', cwd: realpathSync('.'), projectId: 'other' }]
  await assert.rejects(verify(signal), MissingThread)
  ctx.rows = []
  const controller = new AbortController()
  const abort = verify(controller.signal)
  setTimeout(() => controller.abort(), 10)
  await assert.rejects(abort, { name: 'AbortError' })
  const n = calls.length
  const ok = verify(signal)
  setTimeout(() => {
    ctx.rows = [{ id: 'new', cwd: realpathSync('.'), projectId: 'p' }]
  }, 25)
  await ok
  assert.equal(
    calls.slice(n).filter(([op, params]) => op === 'thread/list' && !params.archived).length,
    2
  )
  ctx.rows = []
  await assert.rejects(verify(), MissingThread)
})
