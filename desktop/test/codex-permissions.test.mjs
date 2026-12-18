import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'

const out = await build({
  stdin: {
    contents: "export * from './src/codex-permissions'; export {appRunner} from './src/app-runner'",
    resolveDir: process.cwd(),
  },
  platform: 'node',
  format: 'esm',
  bundle: true,
  write: false,
})
const { codexPermissions, appRunner } = await import(
  'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].contents).toString('base64')
)
const selected = 'permission-selection-by-host-id:local'
const owner = 'electron-renderer-content-owner'
const active = 'electron-owner-atoms:one'
const mode = (agentMode) => ({ kind: 'agent-mode', agentMode })

function directory(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'td-permissions-')))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}

function settings(home) {
  const db = new DatabaseSync(join(home, '.codex-global-state.sqlite'))
  db.exec(
    'CREATE TABLE settings(scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope,key)) WITHOUT ROWID'
  )
  const put = (scope, key, value) =>
    db
      .prepare('INSERT OR REPLACE INTO settings VALUES(?,?,?)')
      .run(scope, key, JSON.stringify(value))
  put('global', owner, 'one')
  return { db, put }
}

test('本机权限 · 仅跟随当前账号的 local 选择，切换账号和收紧权限立即生效', (t) => {
  const home = directory(t)
  const { db, put } = settings(home)
  try {
    put('electron-owner-atoms:other', selected, mode('full-access'))
    put('atom', selected, mode('full-access'))
    put(active, 'permission-selection-by-host-id:remote', mode('full-access'))
    assert.deepEqual(codexPermissions(home, {}), {})
    put(active, 'agent-mode-by-host-id', { local: 'full-access' })
    assert.deepEqual(codexPermissions(home, {}), {
      permissions: ':danger-full-access',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
    })
    put(active, selected, mode('read-only'))
    assert.deepEqual(codexPermissions(home, {}), {
      permissions: ':read-only',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
    })
    put(active, selected, mode('auto'))
    assert.equal(codexPermissions(home, {}).permissions, ':workspace')
    put('global', owner, 'two')
    assert.deepEqual(codexPermissions(home, {}), {})
    put('global', owner, null)
    assert.deepEqual(codexPermissions(home, {}), {})
  } finally {
    db.close()
  }
})

test('本机权限 · 桌面预设、命名配置和自定义模式，不传递额外字段', (t) => {
  const home = directory(t)
  const { db, put } = settings(home)
  try {
    put(active, 'agent-mode-by-host-id', { local: 'full-access' })
    put(active, selected, {
      kind: 'profile',
      profileId: 'team',
      approvalPolicy: 'never',
      cwd: '/other',
    })
    assert.deepEqual(codexPermissions(home, {}), { permissions: 'team' })
    put(active, selected, mode('guardian-approvals'))
    const review = codexPermissions(home, { sandbox_mode: 'read-only' })
    assert.equal(review.permissions, ':read-only')
    assert.equal(review.approvalsReviewer, 'guardian_subagent')
    put(active, selected, mode('granular'))
    assert.equal(codexPermissions(home, {}).approvalPolicy.granular.request_permissions, true)
    for (const choice of [
      mode('custom'),
      mode('unknown'),
      null,
      { kind: 'profile', profileId: ':danger-full-access' },
    ]) {
      put(active, selected, choice)
      assert.deepEqual(codexPermissions(home, {}), {})
    }
  } finally {
    db.close()
  }
})

test('本机权限 · 兼容旧 JSON，存在 SQLite 后不再读取过期的完全访问设置', (t) => {
  const home = directory(t)
  assert.deepEqual(codexPermissions(home, {}), {})
  writeFileSync(
    join(home, '.codex-global-state.json'),
    JSON.stringify({
      [owner]: 'one',
      [active]: { [selected]: mode('full-access') },
    })
  )
  assert.equal(codexPermissions(home, {}).approvalPolicy, 'never')
  const { db } = settings(home)
  db.close()
  assert.deepEqual(codexPermissions(home, {}), {})
  writeFileSync(join(home, '.codex-global-state.sqlite'), 'bad database')
  assert.throws(() => codexPermissions(home, {}))
})

test(
  '本机权限 · 使用桌面内置 Codex 和本地模拟模型验证联网、权限切换与只读隔离',
  {
    skip: process.platform !== 'darwin' || !existsSync('/Applications/Codex.app'),
    timeout: 45000,
  },
  async (t) => {
    const home = directory(t)
    const root = join(home, 'project')
    mkdirSync(root)
    const { db, put } = settings(home)
    let phase = 'review'
    const hits = []
    const approvals = []
    const observations = []
    const server = createServer(async (req, res) => {
      if (req.url === '/probe') {
        hits.push(phase)
        res.end('local-network-ok')
        return
      }
      let raw = ''
      for await (const chunk of req) {
        raw += chunk
      }
      const body = JSON.parse(raw)
      const result =
        phase === 'review'
          ? { intent: 'task', question: '', chatReply: '' }
          : { outcome: 'completed', summary: '完成' }
      const command =
        (phase === 'full-access' || phase === 'auto') &&
        !observations.some((x) => x.phase === phase)
      observations.push({
        phase,
        tools: body.tools.map((tool) => tool.name),
        ok: JSON.stringify(body.input).includes('local-network-ok'),
      })
      const item = command
        ? {
            type: 'function_call',
            name: 'exec_command',
            id: 'fc_test',
            call_id: 'call_test',
            arguments: JSON.stringify({
              cmd:
                '/usr/bin/curl -q -fsS --noproxy "*" --max-time 3 http://127.0.0.1:' +
                server.address().port +
                '/probe',
              ...(phase === 'auto'
                ? {
                    sandbox_permissions: 'require_escalated',
                    justification: '允许本机回环测试吗？',
                  }
                : {}),
            }),
          }
        : {
            type: 'message',
            id: 'msg1',
            role: 'assistant',
            content: [{ type: 'output_text', text: JSON.stringify(result) }],
          }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const emit = (type, params) =>
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...params }) + '\n\n')
      const id = 'resp_' + observations.length
      emit('response.created', { response: { id } })
      emit('response.output_item.added', {
        item: command ? { ...item, arguments: '' } : { ...item, content: [] },
        output_index: 0,
      })
      emit('response.output_item.done', { item, output_index: 0 })
      emit('response.completed', { response: { id, status: 'completed', output: [item] } })
      res.end()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      writeFileSync(
        join(home, 'config.toml'),
        'model_provider="mock"\nmodel="gpt-5.4"\n[model_providers.mock]\nname="Mock"\nwire_api="responses"\nbase_url="http://127.0.0.1:' +
          server.address().port +
          '/v1"\n[features]\ncode_mode=false\n'
      )
      const run = appRunner(home, undefined, undefined, async (method) => {
        approvals.push([phase, method])
        return { decision: 'decline' }
      })
      put(active, selected, mode('full-access'))
      const input = { message: '验证本地联网' }
      const signal = AbortSignal.timeout(40000)
      await run('review', { ...input, projectMode: true }, signal)
      phase = 'isolated'
      await run('work', input, signal)
      for (const obs of observations) {
        assert(!obs.tools.includes('exec_command'))
      }
      for (phase of ['full-access', 'auto', 'read-only']) {
        put(active, selected, mode(phase))
        const result = await run('work', input, signal, {
          root,
          device: 'DE123456',
          started: () => {},
        })
        assert.equal(result.outcome, 'completed')
      }
      assert.deepEqual(approvals, [['auto', 'item/commandExecution/requestApproval']])
      assert.deepEqual(hits, ['full-access'])
      assert(observations.some((obs) => obs.phase === 'full-access' && obs.ok))
    } finally {
      db.close()
      server.closeAllConnections()
      server.close()
    }
  }
)
