import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { api, fixture, unix } from './agent-programs-fixture.mjs'

function server(mode, log) {
  const fs = require('node:fs')
  const email = 'synthetic@example.invalid'
  const orgId = 'f9fa8245-5faa-4898-9a18-3f0d3daeb143'
  if (process.argv.includes('auth')) {
    console.log(
      JSON.stringify({
        loggedIn: true,
        authMethod: mode === 'api' ? 'api_key' : 'claude.ai',
        apiProvider: 'firstParty',
        email,
        orgId: mode === 'org' ? 'different' : orgId,
      })
    )
    return
  }
  if (process.argv.includes('--version')) {
    console.log('2.4.0 (Claude Code)')
    return
  }
  if (process.argv.includes('--help')) {
    console.log(
      mode === 'old'
        ? '--print'
        : '--input-format --output-format --include-partial-messages --setting-sources --strict-mcp-config --tools --no-session-persistence --safe-mode --resume --disable-slash-commands --permission-mode --disallowedTools --settings'
    )
    return
  }
  const args = process.argv.slice(2)
  const session_id = 'e82ec5a6-718b-46a3-80c5-2ed545946478'
  const send = (data) => process.stdout.write(JSON.stringify(data) + '\n')
  const account = {
    email: mode === 'switched' ? 'other@example.invalid' : email,
    apiProvider: 'firstParty',
  }
  const respond = (request_id) =>
    send({
      type: 'control_response',
      response: { subtype: 'success', response: { account }, request_id },
    })
  const result = (result, is_error = false) =>
    send({
      type: 'result',
      session_id,
      result,
      is_error,
      subtype: is_error ? 'error_during_execution' : 'success',
    })
  fs.appendFileSync(log, JSON.stringify(args) + '\n')
  require('node:readline')
    .createInterface({ input: process.stdin })
    .on('line', (line) => {
      fs.appendFileSync(log, line + '\n')
      const command = JSON.parse(line)
      if (command.type === 'control_request') {
        if (command.request.subtype === 'interrupt' && mode !== 'cancel') {
          const request_id = mode === 'cancelWrongId' ? 'different' : command.request_id
          send({ type: 'control_response', response: { subtype: 'success', request_id } })
        } else {
          respond(command.request_id)
        }
        if (command.request.subtype === 'interrupt') {
          result('取消', true)
        }
      } else if (command.type === 'user') {
        if (mode === 'crash') {
          process.exit(13)
        }
        const tools = args[args.indexOf('--tools') + 1]
        send({
          type: 'system',
          subtype: 'init',
          session_id,
          cwd: process.cwd(),
          tools: mode === 'unsafe' ? ['Bash'] : tools ? tools.split(',') : [],
          permissionMode: mode === 'auto' ? 'acceptEdits' : 'default',
          apiKeySource: 'none',
          mcp_servers: [],
          plugins: mode === 'plugin' ? ['untrusted'] : [],
          skills: [],
          slash_commands: [],
        })
        if (mode === 'noAnswer') {
          result('   ')
          return
        }
        if (mode === 'cross') {
          send({
            type: 'result',
            session_id: 'other',
            is_error: false,
            subtype: 'success',
            result: '其他会话',
          })
          return
        }
        if (mode === 'auth') {
          send({
            type: 'assistant',
            session_id,
            message: { content: [] },
            error: 'authentication_failed',
          })
          result('Bearer do not print', true)
          return
        }
        for (const text of ['中文', '测试']) {
          send({
            type: 'stream_event',
            session_id,
            event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
          })
        }
        if (mode.startsWith('cancel')) {
          return
        }
        if (mode === 'normal') {
          send({
            type: 'assistant',
            session_id,
            message: { content: [{ type: 'text', text: '中文测试' }] },
          })
          result('中文测试')
          return
        }
        const input = { file_path: mode === 'hidden' ? '.env' : 'test.txt', content: 'value' }
        send({
          type: 'assistant',
          session_id,
          message: { content: [{ type: 'tool_use', id: 'tool', name: 'Write', input }] },
        })
        if (mode === 'changed') {
          input.file_path = 'other.txt'
        }
        if (mode === 'replay') {
          send({
            type: 'assistant',
            session_id,
            message: { content: [{ type: 'tool_use', id: 'tool', name: 'Write', input }] },
          })
        }
        send({
          type: 'control_request',
          request_id: 'permit',
          request: { subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'tool', input },
        })
      } else if (command.type === 'control_response') {
        if (command.response.response.behavior === 'allow') {
          fs.writeFileSync('test.txt', 'approved')
        }
        result(command.response.response.behavior)
      }
    })
}
const handshake = { version: '2.4.0', protocol: 'Claude stream-json', loadSession: true }
async function run(mode, change = () => {}) {
  const state = fixture(server, mode)
  change(state)
  const result = await api.runClaude(state.launch, { ...state.run, handshake })
  return { ...state, result }
}

test('D03 只读探测实际支持的选项和双向初始化，绝不发送用户提示', unix, async () => {
  const s = fixture(server)
  assert.deepEqual(await api.probeClaude(s.launch), handshake)
  const frames = readFileSync(s.log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(frames.length, 2)
  assert.ok(frames[0].includes('--strict-mcp-config'))
  assert.equal(frames[0][frames[0].indexOf('--permission-prompt-tool') + 1], 'stdio')
  assert.equal(frames[0][frames[0].indexOf('--tools') + 1], '')
  assert.equal(frames[1].request.subtype, 'initialize')
  await assert.rejects(api.probeClaude(fixture(server, 'old').launch), /unsupportedVersion/)
})
test('D03 增量与完整结果分别交付，恢复时核对原会话，禁止错绑', unix, async () => {
  const session = 'e82ec5a6-718b-46a3-80c5-2ed545946478'
  const state = await run('normal', (s) => (s.run.session = session))
  assert.deepEqual(state.events, ['中文', '测试'])
  assert.deepEqual(state.result, {
    state: 'completed',
    answer: { outcome: 'answer', text: '中文测试' },
  })
  assert.deepEqual(state.saved, [session])
  assert.equal((await run('normal', (s) => (s.run.session = 'opaque'))).result.state, 'rejected')
  const mismatch = await run(
    'normal',
    (s) => (s.run.session = '45dbe292-fc4a-4532-9522-0893efac1d81')
  )
  assert.deepEqual(mismatch.saved, [])
  assert.equal(mismatch.result.state, 'unknown')
})
test('D03 空工具模式、审批拒绝、工具参数变化都无副作用，仅批准一次时允许写文件', unix, async () => {
  for (const mode of ['deny', 'changed', 'empty', 'hidden', 'allow']) {
    const s = await run(mode, (s) => (s.run.fileApproval = mode !== 'empty'))
    assert.equal(s.prompts.length, ['changed', 'empty', 'hidden'].includes(mode) ? 0 : 1)
    assert.equal(existsSync(join(s.root, 'test.txt')), mode === 'allow')
    assert.equal(s.result.answer?.text, mode === 'allow' ? 'allow' : 'deny')
  }
})
test('D03 授权过期、崩溃、跨会话、工具超出白名单，停止时透传中断并等待回执', unix, async () => {
  for (const [mode, state] of [
    ['auth', 'authRequired'],
    ['crash', 'unknown'],
    ['cross', 'unknown'],
    ['unsafe', 'unknown'],
    ['cancel', 'cancelled'],
    ['cancelEmpty', 'cancelled'],
    ['cancelWrongId', 'unknown'],
  ]) {
    const s = await run(mode, (s) => {
      if (mode.startsWith('cancel')) {
        s.input.emit = () => s.controller.abort()
      }
    })
    assert.equal(s.result.state, state, mode)
    assert.equal(s.result.answer, undefined)
    assert.deepEqual(s.saved, [])
  }
})

function addAccount(s) {
  const account = {
    accountUuid: 'ea81da15-6994-4dc6-8cbd-c3bc7e5d2165',
    organizationUuid: 'f9fa8245-5faa-4898-9a18-3f0d3daeb143',
    emailAddress: 'synthetic@example.invalid',
  }
  const dir = join(s.home, '.claude')
  const profile = join(s.home, '.claude.json')
  mkdirSync(dir)
  writeFileSync(profile, JSON.stringify({ oauthAccount: account }))
  writeFileSync(join(dir, '.credentials.json'), 'synthetic credential')
  const identity = api.claudeIdentity(s.home)
  assert.ok(identity.identified)
  s.run.claudeAccount = identity.accountRef
  return { dir, profile, identity, account }
}

test('D03 账号与配置指纹不含明文，忽略计数变更，切换账号或修改设置失效，拒绝配置链接', unix, () => {
  const s = fixture(server)
  assert.equal(api.claudeIdentity(s.home).identified, false)
  const { dir, profile, identity, account } = addAccount(s)
  assert.deepEqual(Object.keys(identity).sort(), ['accountRef', 'configRef', 'identified'])
  assert.match(identity.accountRef, /^[a-f0-9]{64}$/)
  assert.match(identity.configRef, /^[a-f0-9]{64}$/)
  writeFileSync(profile, JSON.stringify({ oauthAccount: account, numStartups: 1 }))
  assert.deepEqual(api.claudeIdentity(s.home), identity)
  writeFileSync(join(dir, 'settings.json'), '{}')
  assert.notEqual(api.claudeIdentity(s.home).configRef, identity.configRef)
  writeFileSync(
    profile,
    JSON.stringify({
      oauthAccount: { ...account, accountUuid: '45dbe292-fc4a-4532-9522-0893efac1d81' },
    })
  )
  assert.notEqual(api.claudeIdentity(s.home).accountRef, identity.accountRef)
  symlinkSync(profile, join(dir, 'settings.local.json'))
  assert.equal(api.claudeIdentity(s.home).identified, false)
})

test(
  'D03 委托先核对 OAuth、组织与初始化身份，不符时不发送问题，初始化禁用插件和自动批准',
  unix,
  async () => {
    for (const mode of ['api', 'org', 'switched', 'auto', 'plugin', 'normal']) {
      let started = 0
      const s = await run(mode, (state) => {
        addAccount(state)
        state.input.ctx = { ...state.owner, entry: 'group' }
        state.input.req.text = '检查 @/tmp/example.txt'
        state.run.fileApproval = false
        state.run.started = () => {
          started++
        }
      })
      const commands = existsSync(s.log) ? readFileSync(s.log, 'utf8') : ''
      if (['api', 'org', 'switched'].includes(mode)) {
        assert.equal(s.result.state, 'authRequired')
        assert.ok(!commands.includes('"type":"user"'))
      } else {
        assert.equal(s.result.state, mode === 'normal' ? 'completed' : 'unknown')
        assert.ok(!commands.includes('@/tmp'))
      }
      assert.equal(started, mode === 'normal' ? 1 : 0)
      assert.equal(s.saved.length, started)
    }
    const unknown = await run('normal', (s) => {
      s.input.ctx = { ...s.owner, entry: 'phone' }
    })
    assert.equal(unknown.result.state, 'rejected')
    assert.equal(existsSync(unknown.log), false)
  }
)

test('D03 重放工具编号、审批期间换账号、缺少审批权限和空答案均不可越权或错绑', unix, async () => {
  const replay = await run('replay')
  assert.equal(replay.result.state, 'unknown')
  assert.equal(replay.prompts.length, 0)
  assert.equal(existsSync(join(replay.root, 'test.txt')), false)
  const changed = await run('allow', (s) => {
    const { profile, account } = addAccount(s)
    s.input.approve = async () => {
      writeFileSync(
        profile,
        JSON.stringify({ oauthAccount: { ...account, emailAddress: 'other@example.invalid' } })
      )
      return true
    }
  })
  assert.equal(changed.result.state, 'authRequired')
  assert.equal(existsSync(join(changed.root, 'test.txt')), false)
  const noPermission = await run('allow', (s) => {
    s.input.access.allowed = ['start']
  })
  assert.equal(noPermission.result.state, 'rejected')
  assert.equal(existsSync(noPermission.log), false)
  const empty = await run('noAnswer')
  assert.equal(empty.result.state, 'failed')
  for (const s of [replay, changed, noPermission, empty]) {
    assert.deepEqual(s.saved, [])
  }
})
