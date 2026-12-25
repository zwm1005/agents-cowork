import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { connect } from 'node:net'
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  rmSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { build } from 'esbuild'
import { dshModel } from './dsh-model.mjs'

const binary = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
const options = { skip: !existsSync(binary), timeout: 30000 }
const bundle = await build({
  stdin: {
    contents:
      "export { runDsh } from './src/pwa/dsh-runner'; export { DshCatalog } from './src/mobile/dsh-catalog'; export { DshProxy } from './src/codex-network'",
    resolveDir: process.cwd(),
  },
  platform: 'node',
  bundle: true,
  write: false,
  format: 'cjs',
})

async function fixture(t, replies) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-dsh-test-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const entry = join(root, 'runner.cjs')
  writeFileSync(entry, bundle.outputFiles[0].contents)
  const { runDsh, DshCatalog, DshProxy } = await import(entry)
  const home = join(root, 'dsh')
  const cwd = join(root, '测试项目')
  mkdirSync(cwd)
  const model = await dshModel(home, replies)
  t.after(model.close)
  mkdirSync(join(home, 'storages'))
  writeFileSync(
    join(home, 'storages', 'workspace.json'),
    JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: {
        initialized: true,
        workspaceIds: ['test'],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
      tables: { workspaces: { test: { path: cwd, title: '测试项目', sessionIds: [] } } },
    })
  )
  const catalog = new DshCatalog(home)
  const { owner, projects } = await catalog.list()
  const scope = { owner, projects: [projects[0].fingerprint] }
  const secret = 'fixture-only'
  const snapshot = () => catalog.snapshot(scope, secret)
  const project = (await snapshot()).projects[0].id
  const result = {
    approvals: [],
    output: [],
    turns: [],
    messages: [],
    requests: model.requests,
    baseURL: model.baseURL,
    home,
    proxy: new DshProxy(root, home, async () => 'DIRECT', {}),
    root,
    cwd,
    snapshot,
  }
  result.run = async (text, overrides = {}) => {
    const before = await snapshot()
    const target = await catalog.executionTarget(scope, secret, project, before.threads[0]?.id)
    const signal = overrides.signal ?? AbortSignal.timeout(15000)
    let check
    return runDsh(
      {
        home,
        binary,
        ...target,
        text,
        signal,
        validate: async () => {
          await check
          await catalog.validateTarget(scope, target.projectId, cwd, result.thread)
        },
        onThread: (id) => {
          assert.ok(!result.thread || id === result.thread)
          if (!result.thread) {
            check = catalog.validateTarget(scope, target.projectId, cwd, id, signal)
          }
          result.thread = id
        },
        onTurn: (id) => result.turns.push(id),
        onSteer: () => assert.fail('不能启用未验证的同轮引导'),
        onText: (text) => result.output.push(text),
        onMessages: (messages) => {
          result.messages = messages
        },
        approve: async (request) => {
          result.approvals.push(request)
          return result.approvals.length === 1
        },
        ...overrides,
      },
      result.proxy.network
    )
  }
  return result
}

test('DeepSeek · 真实 SDK 仅经指定代理访问测试模型，关闭后续聊改用直连', options, async (t) => {
  const state = await fixture(t, ['代理成功', '自动成功', '直连成功'])
  const target = new URL(state.baseURL)
  const origin = 'http://harness.invalid'
  const address = join(state.home, '.env')
  let hits = 0
  // 仅转到本测试启动的回环模型，同时兼容 CONNECT 和绝对地址请求。
  const server = createServer((req, res) => {
    if (!req.url.startsWith(origin + '/anthropic/')) {
      res.writeHead(403).end()
      return
    }
    hits++
    const upstream = request(
      new URL(target.origin + req.url.slice(origin.length)),
      { method: req.method, headers: req.headers },
      (response) => {
        res.writeHead(response.statusCode, response.headers)
        response.pipe(res)
      }
    )
    req.pipe(upstream)
  })
  server.on('connect', (req, socket, head) => {
    if (req.url !== 'harness.invalid:80') {
      socket.destroy()
      return
    }
    hits++
    const upstream = connect(Number(target.port), target.hostname, () => {
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n')
      upstream.write(head)
      socket.pipe(upstream).pipe(socket)
    })
    socket.on('error', () => upstream.destroy())
    upstream.on('error', () => socket.destroy())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  writeFileSync(address, 'DEEPSEEK_BASE_URL=' + origin + '/anthropic\n')
  writeFileSync(
    state.proxy.file,
    JSON.stringify({ mode: 'manual', address: String(server.address().port) })
  )
  await state.run('代理测试')
  assert.ok(hits > 0)
  writeFileSync(state.proxy.file, JSON.stringify({ mode: 'auto' }))
  writeFileSync(
    address,
    'DEEPSEEK_BASE_URL=' + origin + '/anthropic\nHTTP_PROXY=' + server.address().port + '\n'
  )
  const manualHits = hits
  await state.run('自动检测测试')
  assert.ok(hits > manualHits)
  const before = hits
  writeFileSync(state.proxy.file, JSON.stringify({ mode: 'off' }))
  writeFileSync(address, 'DEEPSEEK_BASE_URL=' + state.baseURL + '\nhttp_proxy=http://127.0.0.1:1\n')
  await state.run('直连测试')
  assert.equal(hits, before)
  assert.deepEqual(state.output, ['代理成功', '自动成功', '直连成功'])
})

const write = (file_path) => ({ name: 'write', input: { file_path, content: 'hello' } })
test('DeepSeek · SDK 新建、单次文件审批、续聊与拒绝，前后消息和会话一致', options, async (t) => {
  const state = await fixture(t, [write('first.txt'), '已完成', write('second.txt'), '已拒绝'])
  await state.run('请写入测试文件')
  assert.match(state.thread, /^cowork-/)
  assert.deepEqual(state.output, ['已完成'])
  assert.equal(readFileSync(join(state.cwd, 'first.txt'), 'utf8'), 'hello')
  assert.equal(state.approvals.length, 1)
  assert.match(state.approvals[0].detail, /first.txt[\s\S]*hello/)
  assert.equal(state.messages[0].activity?.kind, 'file')
  assert.equal((await state.snapshot()).threads.length, 1)
  await state.run('再试一次')
  assert.deepEqual(state.turns, ['1', '2'])
  assert.deepEqual(state.output, ['已完成', '已拒绝'])
  assert.equal(state.approvals.length, 2)
  assert.equal(state.messages[0].activity.state, 'declined')
  assert.ok(!existsSync(join(state.cwd, 'second.txt')))
  assert.equal((await state.snapshot()).threads.length, 1)
  assert.match(JSON.stringify(state.requests[2].messages), /请写入测试文件/)
  assert.doesNotMatch(JSON.stringify(state.messages), /system|hello|sandbox|approval/)
})

test(
  'DeepSeek · 禁止越界读写、链接、危险工具与超限审批，直接发送文本不执行斜杠命令',
  options,
  async (t) => {
    const state = await fixture(t, [
      { name: 'read', input: { file_path: 'external' } },
      write('../external.txt'),
      write('external'),
      { ...write('long'), input: { file_path: 'long', content: 'x'.repeat(12800) } },
      {
        name: 'write',
        input: {
          file_path: 'no',
          content: 'hello',
          sandbox_permissions: 'danger-full-access',
          justification: 'test',
        },
      },
      '处理结束',
    ])
    const external = join(state.root, 'external.txt')
    writeFileSync(external, 'PRIVATE_CONTENT')
    symlinkSync(external, join(state.cwd, 'external'))
    await state.run('/help')
    assert.deepEqual(state.output, ['处理结束'])
    assert.equal(state.approvals.length, 0)
    assert.equal(readFileSync(external, 'utf8'), 'PRIVATE_CONTENT')
    assert.equal(existsSync(join(state.cwd, 'long')), false)
    assert.equal(existsSync(join(state.cwd, 'no')), false)
    assert.doesNotMatch(JSON.stringify(state.requests), /PRIVATE_CONTENT/)
    assert.deepEqual(state.requests[0].tools.map((t) => t.name).sort(), [
      'edit',
      'list_files',
      'read',
      'write',
    ])
  }
)

test('DeepSeek · 用户停止后结束独立的 SDK 进程，不等待模型继续回复', options, async (t) => {
  const state = await fixture(t, ['WAIT_UNTIL_ABORT'])
  const controller = new AbortController()
  const job = state.run('等待', { signal: controller.signal })
  const rejected = assert.rejects(job)
  for (let i = 0; i < 120 && !state.requests.length; i++) {
    await sleep(50)
  }
  controller.abort()
  await rejected
  assert.equal(state.requests.length, 1)
  assert.deepEqual(state.output, [])
})

test('DeepSeek · 工作区目录、读取和修改，审批后仅允许该次操作', options, async (t) => {
  const state = await fixture(t, [
    { name: 'list_files', input: { file_path: '.' } },
    { name: 'read', input: { file_path: 'main.ts' } },
    { name: 'edit', input: { file_path: 'main.ts', old_string: 'before', new_string: 'after' } },
    write('second.txt'),
    'done',
  ])
  writeFileSync(join(state.cwd, 'main.ts'), 'before')
  writeFileSync(join(state.cwd, '.env'), 'PRIVATE')
  await state.run('修改文件')
  assert.match(JSON.stringify(state.requests[1].messages), /main.ts/)
  assert.doesNotMatch(JSON.stringify(state.requests[1].messages), /\.env/)
  assert.match(JSON.stringify(state.requests[2].messages), /before/)
  assert.match(state.approvals[0].detail, /main.ts[\s\S]*before[\s\S]*after/)
  assert.equal(state.approvals.length, 2)
  assert.equal(readFileSync(join(state.cwd, 'main.ts'), 'utf8'), 'after')
  assert.ok(!existsSync(join(state.cwd, 'second.txt')))
})

test('DeepSeek · 审批期间更换路径为链接时再次拦截', options, async (t) => {
  const state = await fixture(t, [write('out/note.txt'), 'done'])
  const other = join(state.root, 'other')
  mkdirSync(other)
  let asked = false
  await state.run('写文件', {
    approve: async () => {
      asked = true
      symlinkSync(other, join(state.cwd, 'out'))
      return true
    },
  })
  assert.equal(asked, true)
  assert.ok(!existsSync(join(other, 'note.txt')))
  assert.equal(state.messages[0].activity.state, 'failed')
})

test('DeepSeek · 审批途中停止或撤权都不会写入原本待批准的文件', options, async (t) => {
  const state = await fixture(t, [write('no.txt')])
  const controller = new AbortController()
  let asked = false
  const job = state.run('等待写入', {
    signal: controller.signal,
    approve: () => {
      asked = true
      controller.abort()
      return new Promise(() => {})
    },
  })
  await assert.rejects(job)
  assert.ok(asked)
  assert.equal(existsSync(join(state.cwd, 'no.txt')), false)
  const revoked = await fixture(t, [write('never.txt')])
  let valid = true
  await assert.rejects(
    revoked.run('撤销授权', {
      validate: async () => {
        if (!valid) {
          throw new Error('revoked')
        }
      },
      approve: async () => {
        valid = false
        return true
      },
    }),
    /revoked/
  )
  assert.equal(existsSync(join(revoked.cwd, 'never.txt')), false)
})
