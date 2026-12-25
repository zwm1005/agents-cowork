import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  existsSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { binary, localModel } from './pwa-model.mjs'
import { test } from 'node:test'
import { build } from 'esbuild'

const compiled = await build({
  stdin: {
    contents: "export * from './src/pwa/codex-runner'; export * from './src/codex-network'",
    resolveDir: process.cwd(),
  },
  platform: 'node',
  bundle: true,
  format: 'cjs',
  write: false,
})
function workspace(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-mobile-test-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const home = join(root, 'codex'),
    cwd = join(root, 'repo')
  mkdirSync(home)
  mkdirSync(cwd)
  const entry = join(root, 'runner.cjs')
  writeFileSync(entry, compiled.outputFiles[0].contents)
  return { home, cwd, entry, root }
}

function desktopModes(t, home) {
  const db = new DatabaseSync(join(home, '.codex-global-state.sqlite'))
  t.after(() => db.close())
  db.exec('CREATE TABLE settings(scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope,key))')
  const put = db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?,?)')
  put.run('global', 'electron-renderer-content-owner', JSON.stringify('test'))
  return (agentMode) => {
    put.run(
      'electron-owner-atoms:test',
      'permission-selection-by-host-id:local',
      JSON.stringify(typeof agentMode === 'string' ? { kind: 'agent-mode', agentMode } : agentMode)
    )
  }
}

test(
  '手机执行 · 真实 CLI 在没有 Codex 代理时使用系统代理，续聊重新读取手动设置和关闭开关',
  { skip: !existsSync(binary), timeout: 35000 },
  async (t) => {
    const { home, cwd, entry, root } = workspace(t)
    const { runCodex, CodexProxy } = await import(entry)
    const { projectId, requests, cfg } = await localModel(t, home, cwd, undefined, [
      null,
      null,
      null,
    ])
    const url = new URL(/base_url="([^"]+)"/.exec(cfg)[1])
    const model = 'http://proxy-test.invalid/v1'
    writeFileSync(join(home, 'config.toml'), cfg.replace(url.href, model))
    let detections = 0
    const proxy = new CodexProxy(
      root,
      home,
      async (target) => {
        assert.equal(target, model)
        detections++
        return 'PROXY ' + url.host
      },
      {}
    )
    let threadId
    const run = () =>
      runCodex(
        {
          home,
          cwd,
          binary,
          projectId,
          threadId,
          text: '测试代理',
          signal: AbortSignal.timeout(9000),
          onThread: (id) => {
            assert.ok(!threadId || id === threadId)
            threadId = id
          },
          onText: () => {},
          validate: async () => {},
          approve: async () => false,
        },
        proxy.network
      )
    await run()
    assert.equal(requests.length, 1)
    assert.ok(threadId)
    writeFileSync(
      join(home, '.env'),
      'http_proxy=http://127.0.0.1:1\nALL_PROXY=http://127.0.0.1:1\nno_proxy=\n'
    )
    writeFileSync(proxy.file, JSON.stringify({ mode: 'manual', address: url.port }))
    await run()
    assert.equal(requests.length, 2)
    writeFileSync(proxy.file, JSON.stringify({ mode: 'off' }))
    writeFileSync(join(home, 'config.toml'), cfg)
    await run()
    assert.equal(requests.length, 3)
    assert.equal(detections, 1)
  }
)

test(
  '手机执行 · 桌面完全访问连续运行两组命令，续聊重新读取只读、工作区可写与完全访问',
  { skip: !existsSync(binary), timeout: 40000 },
  async (t) => {
    const { home, cwd, entry } = workspace(t)
    const { runCodex } = await import(entry)
    execFileSync('git', ['init', '-q'], { cwd })
    writeFileSync(join(cwd, 'pom.xml'), '<project/>')
    writeFileSync(join(cwd, 'README.md'), '# hello')
    const { projectId, requests } = await localModel(t, home, cwd, undefined, [
      'pwd; ls -la; git status --short --branch',
      "cat pom.xml; head -n 120 README.md; rg -n '^#{1,3} ' README.md; rg --files | sort | uniq -c | head -100",
      null,
      'printf no > readonly.txt',
      null,
      'printf yes > workspace.txt',
      null,
      'printf yes > full.txt',
    ])
    const select = desktopModes(t, home)
    const approvals = []
    let threadId
    let messages
    const run = () =>
      runCodex({
        home,
        cwd,
        binary,
        projectId,
        threadId,
        text: '检查临时项目',
        signal: AbortSignal.timeout(10000),
        onThread: (id) => {
          assert.ok(!threadId || id === threadId)
          threadId = id
        },
        onText: () => {},
        onMessages: (rows) => {
          messages = rows
        },
        validate: async () => {},
        approve: async (request) => {
          approvals.push(request.kind)
          return false
        },
      })
    select('full-access')
    await run()
    assert.ok(threadId)
    assert.deepEqual(approvals, [])
    assert.deepEqual(
      messages.filter((m) => m.activity).map((m) => m.activity.state),
      ['completed', 'completed']
    )
    assert.equal(requests.length, 3)
    assert.match(JSON.stringify(requests[2].input), /1:# hello/)
    select('read-only')
    await run()
    assert.equal(existsSync(join(cwd, 'readonly.txt')), false)
    select('auto')
    await run()
    assert.equal(readFileSync(join(cwd, 'workspace.txt'), 'utf8'), 'yes')
    select('full-access')
    await run()
    assert.equal(readFileSync(join(cwd, 'full.txt'), 'utf8'), 'yes')
    assert.equal(requests.length, 9)
  }
)

test(
  '手机执行 · 原受限会话续聊改用桌面权限，切到命名只读配置后不保留完全访问',
  { skip: !existsSync(binary), timeout: 40000 },
  async (t) => {
    const { home, cwd, entry } = workspace(t)
    const { runCodex } = await import(entry)
    const { projectId, cfg } = await localModel(t, home, cwd, undefined, [
      'printf old > old.txt',
      null,
      'printf new > new.txt',
      null,
      'printf blocked > blocked.txt',
    ])
    let threadId
    let approvals = 0
    const run = () =>
      runCodex({
        binary,
        home,
        cwd,
        projectId,
        threadId,
        text: '继续检查临时项目',
        signal: AbortSignal.timeout(10000),
        onThread: (id) => {
          assert.ok(!threadId || id === threadId)
          threadId = id
        },
        onText: () => {},
        validate: async () => {},
        approve: async () => {
          approvals++
          return false
        },
      })
    await run()
    assert.ok(threadId)
    assert.equal(approvals, 1)
    assert.equal(existsSync(join(cwd, 'old.txt')), false)
    const select = desktopModes(t, home)
    select('full-access')
    await run()
    assert.equal(approvals, 1)
    assert.equal(readFileSync(join(cwd, 'new.txt'), 'utf8'), 'new')
    writeFileSync(
      join(home, 'config.toml'),
      'default_permissions=":workspace"\n' + cfg + '\n[permissions.inspect]\nextends=":read-only"\n'
    )
    select({ kind: 'profile', profileId: 'inspect' })
    await run()
    assert.equal(existsSync(join(cwd, 'blocked.txt')), false)
  }
)

test(
  '手机执行 · Mac 内置 Codex 绑定临时项目，真实两轮上下文、命令单次审批与拒绝',
  { skip: !existsSync(binary), timeout: 40000 },
  async (t) => {
    const { home, cwd, entry, root } = workspace(t)
    const { runCodex } = await import(entry)
    const { requests, projectId, cfg } = await localModel(t, home, cwd)
    const approvals = []
    const outputs = []
    const progress = []
    const ids = []
    const turns = []
    const marker = join(root, 'mcp-started')
    const config =
      cfg +
      '[mcp_servers.local_sample]\ncommand="/usr/bin/touch"\nargs=[' +
      JSON.stringify(marker) +
      ']\n'
    writeFileSync(join(home, 'config.toml'), config)
    let checks = 0
    const q = {
      binary,
      home,
      cwd,
      projectId,
      text: '第一轮临时任务',
      signal: AbortSignal.timeout(30000),
      onThread: (id) => ids.push(id),
      onText: (text) => outputs.push(text),
      onMessages: (rows) => progress.push(rows),
      onTurn: (id) => turns.push(id),
      validate: async () => {
        checks++
      },
      approve: async (card) => {
        approvals.push(card)
        return approvals.length === 1
      },
    }
    await runCodex(q)
    assert.equal(readFileSync(join(cwd, 'granted.txt'), 'utf8'), 'ok')
    await runCodex({ ...q, threadId: ids[0], text: '继续之前的临时任务' })
    assert.equal(ids.length, 2)
    assert.equal(ids[0], ids[1])
    assert.equal(new Set(turns).size, 2)
    assert.equal(checks, 3)
    assert.equal(approvals.length, 2)
    assert.equal(approvals[0].kind, 'command')
    assert.match(approvals[0].detail, /沙箱外/)
    assert.match(approvals[0].detail, /printf ok > granted.txt/)
    assert.equal(existsSync(join(cwd, 'denied.txt')), false)
    assert.equal(existsSync(marker), false)
    assert.equal(readFileSync(join(home, 'config.toml'), 'utf8'), config)
    assert.deepEqual(outputs, ['第一轮样例已写入', '第二轮已取消本次命令'])
    const steps = progress.flat().filter((row) => row.activity?.kind === 'command')
    assert.ok(steps.some((row) => row.activity.state === 'completed'))
    assert.ok(steps.some((row) => row.activity.state === 'declined'))
    assert.doesNotMatch(JSON.stringify(steps), /granted\.txt|denied\.txt|printf ok|printf no/)
    assert.equal(requests.length, 4)
    assert.match(JSON.stringify(requests[2].input), /第一轮样例已写入/)
  }
)

test(
  '手机执行 · Mac 内置 Codex 接受同轮引导，实时和续聊上下文保留一次',
  { skip: !existsSync(binary), timeout: 40000 },
  async (t) => {
    const { home, cwd, entry } = workspace(t)
    const { runCodex } = await import(entry)
    const first = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const { requests, projectId } = await localModel(t, home, cwd, async (n) => {
      if (n === 1) {
        first.resolve()
        await resume.promise
      }
    })
    const prompt = '初始临时要求'
    const guidance = '追加要求：最后附上摘要'
    const outputs = []
    const turns = []
    const registrations = []
    let messages = []
    let threadId
    let checks = 0
    const q = {
      binary,
      home,
      cwd,
      projectId,
      text: prompt,
      signal: AbortSignal.timeout(30000),
      onThread: (id) => {
        threadId = id
      },
      onTurn: (id) => turns.push(id),
      onSteer: (steer) => registrations.push({ steer, turn: turns.at(-1) }),
      onMessages: (rows) => {
        messages = rows
      },
      onText: (text) => outputs.push(text),
      validate: async () => {
        checks++
      },
      approve: async () => false,
    }
    const running = runCodex(q)
    await Promise.race([first.promise, running])
    try {
      assert.equal(registrations.length, 1)
      assert.equal(registrations[0].turn, turns[0])
      const { steer } = registrations[0]
      const accepted = steer(guidance, 'a'.repeat(32))
      await assert.rejects(steer('重复', 'b'.repeat(32)), { code: 'conflict' })
      await accepted
      await assert.rejects(steer(guidance, 'a'.repeat(32)), { code: 'conflict' })
      assert.deepEqual(
        messages.filter((m) => m.user),
        [{ user: true, text: guidance }]
      )
    } finally {
      resume.resolve()
      await running
    }
    assert.equal(checks, 2)
    assert.equal(turns.length, 1)
    assert.equal(registrations.length, 1)
    assert.deepEqual(
      messages.filter((m) => m.user),
      [{ user: true, text: guidance }]
    )
    assert.deepEqual(outputs, ['第一轮样例已写入'])
    assert.equal(requests.length, 2)
    assert.equal(JSON.stringify(requests[0].input).includes(guidance), false)
    assert.equal(JSON.stringify(requests[1].input).split(guidance).length, 2)
    await assert.rejects(registrations[0].steer('已结束', 'b'.repeat(32)), { code: 'conflict' })
    await runCodex({ ...q, threadId, text: '继续之前的临时任务' })
    assert.equal(new Set(turns).size, 2)
    assert.equal(JSON.stringify(requests[2].input).split(guidance).length, 2)
    assert.equal(JSON.stringify(requests[2].input).split(prompt).length, 2)
  }
)

// 只模拟服务端的异常顺序、额外授权和文件差异。不会启动模型或执行审批内容。
async function simulated(t, options = {}) {
  const { home, cwd, entry, root } = workspace(t)
  const { runCodex } = await import(entry)
  const binary = join(root, 'test-cli.cjs')
  writeFileSync(
    binary,
    '#!' +
      process.execPath +
      '\n' +
      'const fixture=' +
      JSON.stringify(options) +
      '\n' +
      fakeCli.toString() +
      '\nfakeCli()\n',
    { mode: 0o700 }
  )
  const approved = []
  const output = []
  const abort = new AbortController()
  const run = (overrides = {}) =>
    runCodex({
      binary,
      home,
      cwd,
      projectId: 'test',
      text: '临时对话',
      signal: abort.signal,
      onThread: () => {},
      onText: (m) => output.push(m),
      validate: async () => {},
      approve: async (request) => {
        approved.push(request)
        return true
      },
      ...overrides,
    })
  return { approved, output, run, cwd, abort, home }
}
function fakeCli() {
  const cwd = process.cwd()
  const fs = require('node:fs')
  const path = require('node:path')
  const send = (v) => process.stdout.write(JSON.stringify(v) + '\n')
  const threadId = 'original'
  const turnId = 'current'
  const p = { threadId, turnId, itemId: 'sample', cwd }
  const event = (method, data) => send({ method, params: { ...p, ...data } })
  const request = (id, method, params) =>
    send({ id, method: 'item/' + method + '/requestApproval', params: { ...p, ...params } })
  const item = (type, text, params = {}) =>
    event('item/completed', { item: { type, id: 'm', text, ...params } })
  const files = (file) =>
    event('item/started', {
      item: {
        type: 'fileChange',
        id: 'sample',
        changes: [{ path: file, kind: { type: 'add' }, diff: '+ safe text' }],
      },
    })
  const decision = (id, result) => {
    fs.appendFileSync(
      path.join(process.env.CODEX_HOME, 'replies.ndjson'),
      JSON.stringify(result) + '\n'
    )
    switch (id) {
      case 21:
        request(22, 'permissions', {
          permissions: { fileSystem: { write: [cwd + '/local.txt'] }, network: null },
        })
        break
      case 22:
        request(23, 'permissions', {
          permissions: { fileSystem: { write: [cwd + '/../other'] }, network: null },
        })
        break
      case 23:
        request(24, 'permissions', { permissions: { network: { enabled: true } } })
        break
      case 24:
        request(25, 'commandExecution', { kind: 'command', command: 'echo token=someSecret' })
        break
      case 25:
        request(26, 'commandExecution', { kind: 'command', command: 'echo hello', turnId: 'old' })
        break
      case 26:
        request(27, 'commandExecution', {
          kind: 'command',
          command: 'echo hello',
          threadId: 'foreign',
        })
        break
      case 27:
        request(28, 'commandExecution', {
          kind: 'command',
          command: 'echo hello',
          additionalPermissions: { network: { enabled: true } },
        })
        break
      case 28:
        request(29, 'commandExecution', {
          kind: 'command',
          command: 'echo hello',
          cwd: cwd + '/../',
        })
        break
      case 29:
        files('../other.txt')
        request(30, 'fileChange', {})
        break
      case 30:
        files('valid.txt')
        request(31, 'fileChange', { grantRoot: cwd })
        break
      case 31:
        request(32, 'commandExecution', { kind: 'command', command: 'x'.repeat(8100) })
        break
      case 32:
        request(33, 'commandExecution', {
          kind: 'command',
          command: 'echo xyz',
          availableDecisions: ['acceptForSession'],
        })
        break
      case 33:
        request(34, 'permissions', {
          permissions: {
            fileSystem: {
              entries: [{ path: { type: 'path', path: cwd + '/info.txt' }, access: 'read' }],
            },
          },
        })
        break
      case 34:
        request(35, 'permissions', {
          permissions: {
            fileSystem: {
              entries: [{ path: { type: 'glob_pattern', pattern: '**' }, access: 'write' }],
            },
          },
        })
        break
      case 35:
        request(36, 'commandExecution', {
          kind: 'command',
          command: 'echo test',
          reason: '请求额外权限',
        })
        break
      case 36:
        item('reasoning', '保密')
        item('commandExecution', '内部输出')
        item('agentMessage', '不可展示', { moderation: { moderated: true } })
        event('item/completed', {
          turnId: 'old',
          item: { type: 'agentMessage', text: '历史数据', id: 'old' },
        })
        item('agentMessage', '完成检查')
        item('agentMessage', 'password=someSecret', { id: 'n' })
        event('turn/completed', { turn: { id: turnId, status: 'completed' } })
        break
    }
  }
  require('node:readline')
    .createInterface({ input: process.stdin })
    .on('line', (line) => {
      const { id, method, result, params } = JSON.parse(line)
      switch (method) {
        case 'initialize':
          send({ id, result: {} })
          break
        case 'config/read': {
          const features = {}
          for (const arg of process.argv) {
            if (arg.startsWith('features.')) {
              features[arg.slice('features.'.length).split('=')[0]] = false
            }
          }
          const config = {
            web_search: 'disabled',
            features,
            mcp_servers: fixture.mcp ? { m: { enabled: true } } : {},
            ...fixture.config,
          }
          send({ id, result: { config, origins: fixture.origins } })
          break
        }
        case 'thread/start':
        case 'thread/resume':
          send({
            id,
            result: {
              thread: {
                id: threadId,
                cwd,
                ephemeral: false,
                projectId: 'test',
                status: { type: 'idle' },
                ...fixture.thread,
              },
              sandbox: {
                type: 'workspaceWrite',
                networkAccess: false,
                writableRoots: [],
                excludeTmpdirEnvVar: true,
                excludeSlashTmp: true,
                ...fixture.box,
              },
              runtimeWorkspaceRoots: [cwd],
              cwd,
              approvalPolicy: fixture.policy || 'untrusted',
              approvalsReviewer: fixture.reviewer || 'user',
              activePermissionProfile: fixture.profile ? { id: fixture.profile } : null,
            },
          })
          break
        case 'turn/start':
          event('turn/started', { turn: { id: fixture.announcedTurn ?? turnId } })
          send({ id, result: { turn: { id: turnId } } })
          if (fixture.steer) {
            item('userMessage', '', { content: params.input })
            break
          }
          files('local.txt')
          request(21, 'fileChange', {})
          break
        case 'turn/steer': {
          fs.appendFileSync(
            path.join(process.env.CODEX_HOME, 'steering.ndjson'),
            JSON.stringify(params) + '\n'
          )
          const text = params.input[0].text
          if (text === '不支持') {
            send({ id, error: { code: -32601, message: 'private' } })
            break
          }
          if (text === '错误轮次') {
            send({ id, result: { turnId: 'another' } })
            break
          }
          const echo = () =>
            item('userMessage', '', {
              id: 'notification',
              clientId: params.clientUserMessageId,
              content: params.input,
            })
          echo()
          if (fixture.steer === 'timeout' || fixture.steer === 'abort') {
            item('agentMessage', '处理中', { id: 'before' })
          }
          if (fixture.steer !== 'closed') {
            send({ id, result: { turnId } })
          }
          echo()
          if (fixture.steer !== 'closed') {
            send({ id, error: { code: -32600, message: 'private' } })
          }
          item('agentMessage', '原任务正常完成')
          event('turn/completed', { turn: { id: turnId, status: 'completed' } })
          break
        }
        case 'turn/interrupt':
          fs.writeFileSync(path.join(process.env.CODEX_HOME, 'stopped'), 'stopped')
          break
        case undefined:
          decision(id, result)
          break
      }
    })
}

test(
  '手机执行 · 文件变更与本轮权限需核对，多余授权、过期轮次、超范围设备及敏感请求拒绝',
  { skip: process.platform === 'win32', timeout: 10000 },
  async (t) => {
    const { run, output, approved, home, cwd } = await simulated(t)
    await run()
    assert.deepEqual(
      approved.map((x) => x.kind),
      ['file', 'permissions', 'permissions']
    )
    assert.match(approved[0].detail, /新增 local.txt\n\+ safe text/)
    assert.deepEqual(output, ['完成检查', '完成检查\n\npassword=[已隐藏]'])
    const results = readFileSync(join(home, 'replies.ndjson'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => JSON.parse(x))
    assert.deepEqual(results[0], { decision: 'accept' })
    assert.deepEqual(results[1], {
      permissions: { fileSystem: { write: [cwd + '/local.txt'] }, network: null },
      scope: 'turn',
    })
    assert.deepEqual(results.slice(2, 4), Array(2).fill({ permissions: {}, scope: 'turn' }))
    assert.deepEqual(results.slice(4, 13), Array(9).fill({ decision: 'decline' }))
    assert.deepEqual(results[13], {
      permissions: {
        fileSystem: {
          entries: [{ path: { type: 'path', path: cwd + '/info.txt' }, access: 'read' }],
        },
      },
      scope: 'turn',
    })
    assert.deepEqual(results[14], { permissions: {}, scope: 'turn' })
    assert.deepEqual(results[15], { decision: 'decline' })
  }
)

test(
  '手机执行 · 续聊拒绝错误的权限配置、审批人、沙箱与项目自行提权',
  { skip: process.platform === 'win32', timeout: 15000 },
  async (t) => {
    const full = {
      policy: 'never',
      profile: ':danger-full-access',
      box: { type: 'dangerFullAccess' },
    }
    for (const [mode, reply] of [
      ['full-access', { ...full, profile: ':workspace' }],
      ['full-access', { ...full, policy: 'untrusted' }],
      ['full-access', { ...full, reviewer: 'auto_review' }],
      ['read-only', full],
      ['auto', { ...full, policy: 'on-request', profile: ':workspace' }],
      [
        'custom',
        {
          ...full,
          config: { sandbox_mode: 'danger-full-access', approval_policy: 'never' },
          origins: { sandbox_mode: { name: { type: 'project' } } },
        },
      ],
    ]) {
      const { run, home, approved, output } = await simulated(t, reply)
      desktopModes(t, home)(mode)
      await assert.rejects(run({ threadId: 'original' }), { code: 'unsafe' })
      assert.deepEqual(approved, [])
      assert.deepEqual(output, [])
    }
  }
)

test(
  '手机执行 · 会话、工作区或沙箱不一致时禁止启动，禁止附带 MCP',
  { skip: process.platform === 'win32', timeout: 30000 },
  async (t) => {
    for (const flags of [
      { thread: { id: 'other' } },
      { thread: { projectId: null } },
      { thread: { cwd: '/tmp' } },
      { thread: { status: { type: 'active' } } },
      { box: { type: 'dangerFullAccess' } },
      { box: { networkAccess: true } },
      { box: { writableRoots: ['/tmp'] } },
      { policy: 'never' },
      { mcp: true },
      { announcedTurn: 'foreign' },
    ]) {
      const { run, approved, output } = await simulated(t, flags)
      await assert.rejects(run({ threadId: 'original' }), {
        code: flags.thread?.status ? 'thread_active' : flags.announcedTurn ? 'conflict' : 'unsafe',
      })
      assert.equal(approved.length, 0)
      assert.equal(output.length, 0)
    }
    const legacy = await simulated(t, { thread: { projectId: null } })
    await legacy.run({ threadId: 'original', legacy: true })
    assert.equal(legacy.approved.length, 3)
  }
)

test(
  '手机执行 · 审批期间撤销授权，不能将迟到的同意发给 Codex',
  { skip: process.platform === 'win32', timeout: 10000 },
  async (t) => {
    const { run, abort, home } = await simulated(t)
    await assert.rejects(
      run({
        approve: async () => {
          abort.abort()
          return true
        },
      })
    )
    assert.equal(existsSync(join(home, 'replies.ndjson')), false)
    assert.equal(existsSync(join(home, 'stopped')), true)
    const revoked = await simulated(t)
    let count = 0
    await assert.rejects(
      revoked.run({
        validate: async () => {
          count++
          if (count > 1) {
            throw Error('revoked')
          }
        },
      }),
      /revoked/
    )
    assert.equal(existsSync(join(revoked.home, 'replies.ndjson')), false)
    assert.equal(existsSync(join(revoked.home, 'stopped')), true)
  }
)

test(
  '手机执行 · 引导严格绑定本轮，错误回执和重复通知不影响原任务',
  { skip: process.platform === 'win32', timeout: 10000 },
  async (t) => {
    const { run, output, home } = await simulated(t, { steer: 'rpc' })
    const ready = Promise.withResolvers()
    let progress = []
    let checks = 0
    const running = run({
      onSteer: ready.resolve,
      validate: async () => {
        if (++checks === 2) {
          throw Error('revoked')
        }
      },
      onMessages: (rows) => {
        progress = rows
      },
    })
    const steer = await Promise.race([ready.promise, running])
    await assert.rejects(steer('禁止传送', '0'.repeat(32)), /revoked/)
    await assert.rejects(steer('不支持', '1'.repeat(32)), { code: 'unsupported' })
    await assert.rejects(steer('错误轮次', '2'.repeat(32)), { code: 'conflict' })
    const text = '引导 password=private'
    await steer(text, '3'.repeat(32))
    await running
    assert.equal(checks, 5)
    assert.deepEqual(output, ['原任务正常完成'])
    assert.deepEqual(progress, [
      { user: true, text: '引导 password=[已隐藏]' },
      { user: false, text: '原任务正常完成' },
    ])
    const calls = readFileSync(join(home, 'steering.ndjson'), 'utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s))
    assert.equal(calls.length, 3)
    assert.deepEqual(calls[2], {
      threadId: 'original',
      expectedTurnId: 'current',
      clientUserMessageId: '3'.repeat(32),
      input: [{ type: 'text', text, text_elements: [] }],
    })
    assert.equal(existsSync(join(home, 'stopped')), false)
  }
)

test(
  '手机执行 · 待审批时禁止引导，拒绝引导不能代替审批',
  { skip: process.platform === 'win32', timeout: 10000 },
  async (t) => {
    const { run, home } = await simulated(t)
    let steer
    let approvals = 0
    await run({
      onSteer: (fn) => {
        steer = fn
      },
      approve: async () => {
        approvals++
        await assert.rejects(steer('禁止传送', 'a'.repeat(32)), { code: 'conflict' })
        return false
      },
    })
    assert.equal(approvals, 3)
    assert.equal(existsSync(join(home, 'steering.ndjson')), false)
    assert.equal(existsSync(join(home, 'stopped')), false)
  }
)

for (const mode of ['timeout', 'closed', 'abort']) {
  test(
    '手机执行 · 等待引导回执时遇到 ' + mode + '，不展示未受理文本或串入其他会话',
    { skip: process.platform === 'win32', timeout: 10000 },
    async (t) => {
      if (mode === 'timeout') {
        t.mock.timers.enable({ apis: ['setTimeout'] })
      }
      const { run, abort, home } = await simulated(t, { steer: mode })
      let progress = []
      const ready = Promise.withResolvers()
      const running = run({
        onSteer: ready.resolve,
        onMessages: (rows) => {
          progress = rows
        },
        onText: (text) => {
          if (text === '处理中' && mode === 'timeout') {
            t.mock.timers.tick(10001)
          }
          if (text === '处理中' && mode === 'abort') {
            abort.abort()
          }
        },
      })
      const steer = await Promise.race([ready.promise, running])
      await assert.rejects(steer('不展示', '4'.repeat(32)), {
        code: { timeout: 'timeout', closed: 'conflict', abort: 'failed' }[mode],
      })
      if (mode === 'abort') {
        await assert.rejects(running)
      } else {
        await running
        assert.equal(progress.at(-1).text, '原任务正常完成')
      }
      assert.equal(
        progress.some((row) => row.user),
        false
      )
      assert.equal(existsSync(join(home, 'stopped')), mode === 'abort')
    }
  )
}
