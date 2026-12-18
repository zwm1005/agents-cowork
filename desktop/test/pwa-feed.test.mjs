import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'

const compiled = await build({
  entryPoints: ['src/pwa/execution-feed.ts'],
  platform: 'node',
  bundle: true,
  format: 'esm',
  write: false,
})
const { ExecutionFeed } = await import(
  'data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].contents).toString('base64')
)

const user = { type: 'userMessage', id: 'u', content: [{ type: 'text', text: '查看改动' }] }
const answer = { type: 'agentMessage', id: 'a', text: '完成检查' }
const command = {
  type: 'commandExecution',
  id: 'call-private',
  command: "/bin/zsh -lc 'git status --short /Users/private/.env'",
  cwd: '/Users/private/project',
  aggregatedOutput: 'private stdout',
}
const image = (id) => ({ type: 'imageView', id, path: '/Users/private/picture.png' })
function history(...items) {
  const feed = new ExecutionFeed()
  for (const item of items) {
    feed.update(item, 'completed')
  }
  return feed.messages()
}

test('进度 · 开始与完成原位更新，乱序通知不倒退，图片按同段同状态合并', () => {
  const feed = new ExecutionFeed()
  feed.update(user, 'completed')
  feed.update(command, 'started')
  feed.update(image('1'), 'started')
  assert.deepEqual(
    feed.messages().map((m) => m.text),
    ['查看改动', '正在运行 git status', '正在查看 1 张图像']
  )
  feed.update(image('1'), 'completed')
  feed.update(image('2'), 'started')
  assert.equal(feed.messages().length, 4)
  feed.update(image('3'), 'completed')
  feed.update(image('2'), 'completed')
  feed.update({ ...command, status: 'completed' }, 'completed')
  feed.update(command, 'started')
  feed.update(answer, 'started')
  assert.equal(feed.messages().length, 3)
  feed.update(answer, 'completed')
  feed.update(image('4'), 'completed')
  const rows = feed.messages()
  assert.deepEqual(
    rows,
    history(user, command, image('1'), image('2'), image('3'), answer, image('4'))
  )
  assert.deepEqual(
    rows.map((m) => m.text),
    ['查看改动', '已运行 git status', '已查看 3 张图像', '完成检查', '已查看 1 张图像']
  )
  assert.deepEqual(rows[2].activity, { kind: 'image', count: 3, state: 'completed' })
  assert.doesNotMatch(JSON.stringify(rows), /private|Users|picture|stdout|\.env|--short/)
})

test('进度 · 多文件增删统计区分整文件和分块差异，未生效时不报行数', () => {
  const changes = [
    {
      path: '/private/index.html',
      kind: { type: 'update', move_path: null },
      diff:
        '--- a/index.html\n+++ b/index.html\n@@ -1 +1 @@\n' +
        '+private\n'.repeat(118) +
        '-private\n'.repeat(62) +
        '+++counter\n---counter\n context',
    },
    { path: 'C:\\private\\测试.ts', kind: { type: 'add' }, diff: 'private\r\n\r\nprivate\r\n' },
    { path: 'private/old.txt', kind: { type: 'delete' }, diff: 'private\nprivate' },
    {
      path: 'private/token=private',
      kind: { type: 'update', move_path: 'safe/new.txt' },
      diff: '+private',
    },
  ]
  const edit = { type: 'fileChange', id: 'e', changes }
  const feed = new ExecutionFeed()
  feed.update(edit, 'started')
  assert.equal(feed.messages()[0].text, '正在编辑 index.html')
  assert.equal(feed.messages()[0].activity.added, undefined)
  feed.update({ ...edit, status: 'completed' }, 'completed')
  const rows = feed.messages()
  assert.deepEqual(
    rows.map(({ text, activity: { added, removed } }) => [text, added, removed]),
    [
      ['已编辑 index.html', 119, 63],
      ['已新增 测试.ts', 3, 0],
      ['已删除 old.txt', 0, 2],
      ['已编辑 new.txt', 1, 0],
    ]
  )
  assert.doesNotMatch(JSON.stringify(rows), /private|counter|context/)
  const denied = history({ ...edit, status: 'declined' })
  assert.ok(denied.every((m) => m.activity.state === 'declined' && m.activity.added === undefined))
})

test('进度 · 历史状态、子任务、搜索及工具只公开固定动作，不泄露参数和推理', () => {
  const rows = history(
    { ...command, status: 'inProgress' },
    { ...command, id: 'c2', status: 'failed', command: 'private --private' },
    { ...command, id: 'c3', status: 'declined', command: 'npm run private' },
    { ...command, id: 'c4', exitCode: 2, command: 'git private --password private' },
    { type: 'webSearch', id: 'w', query: 'private', results: ['private'] },
    {
      type: 'mcpToolCall',
      id: 'm',
      tool: 'private',
      arguments: { x: 'private' },
      error: 'private',
      status: 'failed',
    },
    { type: 'subAgentActivity', id: 's', agentPath: 'private', kind: 'started' },
    { type: 'dynamicToolCall', id: 'd', arguments: 'private', success: false },
    { type: 'collabAgentToolCall', id: 't', prompt: 'private', status: 'interrupted' },
    { type: 'imageGeneration', id: 'g', revisedPrompt: 'private', result: 'private' },
    { type: 'reasoning', id: 'r', summary: ['private'], text: 'private' },
    { type: 'agentMessage', id: 'mod', text: 'private', moderation: { moderated: true } },
    { type: 'functionCallOutput', id: 'f', output: 'private' },
    { ...answer, text: 'password=private' }
  )
  assert.deepEqual(
    rows.map((m) => m.activity?.state),
    [
      'running',
      'failed',
      'declined',
      'failed',
      'completed',
      'failed',
      'completed',
      'failed',
      'failed',
      'completed',
      undefined,
    ]
  )
  assert.match(rows[2].text, /npm run$/)
  assert.equal(rows.at(-1).text, 'password=[已隐藏]')
  assert.doesNotMatch(JSON.stringify(rows), /private|--password/)
})

test('进度 · 敏感或伪装文件名隐藏，长会话保留最终助手回答', () => {
  const paths = [
    '.env.private',
    'password-private.key',
    'sk-private111111111111.txt',
    'private\u202e.txt',
    'private\n.txt',
  ]
  const changes = paths.map((path) => ({ path, kind: { type: 'add' }, diff: 'private' }))
  const rows = history({ type: 'fileChange', id: 'e', changes })
  assert.doesNotMatch(JSON.stringify(rows), /private/)
  const feed = new ExecutionFeed()
  feed.update(user, 'completed')
  for (let i = 0; i < 10; i++) {
    feed.update({ ...answer, id: 'm' + i, text: '大'.repeat(30000) }, 'completed')
  }
  feed.update(answer, 'completed')
  for (let i = 0; i < 300; i++) {
    feed.update({ ...command, id: 'c' + i }, 'completed')
  }
  const result = feed.messages()
  assert.ok(result.length <= 100)
  assert.ok(result.map((m) => m.text).join('').length <= 48000)
  assert.equal(result[0].text, '查看改动')
  assert.equal(result[1].text, '完成检查')
})

test('进度 · 目录变量后识别安全命令，分批查看的图像按回复汇总', () => {
  const rows = history(
    ...Array.from({ length: 19 }, (_, i) => image(String(i))),
    {
      ...command,
      command:
        "/bin/zsh -lc 'W=/Users/private/project; J=$W/private; cd $J && git diff -- private; node private.cjs'",
    },
    ...Array.from({ length: 3 }, (_, i) => image('next' + i)),
    answer,
    image('more')
  )
  assert.deepEqual(
    rows.map((r) => r.text),
    ['已查看 22 张图像', '已运行 git diff、node', '完成检查', '已查看 1 张图像']
  )
})
