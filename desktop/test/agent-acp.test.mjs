import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, linkSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { api, fixture, unix } from './agent-programs-fixture.mjs'

function server(mode, log) {
  const fs = require('node:fs')
  const sessionId = 'session-1'
  const send = (data) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n')
  const update = (update) => send({ method: 'session/update', params: { sessionId, update } })
  const chunk = (text) =>
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  function finish() {
    send({ id: 3, result: { stopReason: 'end_turn' } })
  }
  require('node:readline')
    .createInterface({ input: process.stdin })
    .on('line', (line) => {
      fs.appendFileSync(log, line + '\n')
      const { method, id, params, result } = JSON.parse(line)
      if (method === 'initialize') {
        if (mode === 'malformed') {
          process.stdout.write('debug banner\n')
        }
        const data = {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: mode === 'version' ? 2 : 1,
            agentInfo: { name: '虚拟助手', version: '1.2.3' },
            agentCapabilities: { loadSession: true },
          },
        }
        const bytes = Buffer.from(JSON.stringify(data) + '\n')
        const pivot = bytes.indexOf(Buffer.from('虚')) + 1
        process.stdout.write(bytes.subarray(0, pivot))
        setTimeout(() => process.stdout.write(bytes.subarray(pivot)), 5)
      } else if (method === 'session/load') {
        chunk('不应转发的历史')
        send({ id, result: {} })
      } else if (method === 'session/new') {
        if (mode === 'auth') {
          send({ id, error: { code: -32000, message: '请登录' } })
        } else {
          send({ id: mode === 'order' ? 3 : id, result: { sessionId } })
        }
      } else if (method === 'session/prompt') {
        send({ method: 'extension/test', params: {} })
        if (mode === 'crash') {
          process.exit(9)
        }
        if (mode === 'other') {
          send({
            method: 'session/update',
            params: {
              sessionId: 'other',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '错误会话' },
              },
            },
          })
          return
        }
        if (mode === 'network') {
          chunk(
            [
              process.env.HTTPS_PROXY,
              process.env.SHOULD_NOT_LEAK ?? 'empty',
              ...process.argv.slice(2),
            ].join('|')
          )
          finish()
          return
        }
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hidden' } })
        chunk('开始')
        if (mode === 'cancel' || mode === 'delayed-cancel' || mode === 'ignore-cancel') {
          return
        }
        const path =
          mode === 'escape'
            ? '../elsewhere.txt'
            : mode === 'ambiguous'
              ? 'link/../demo.txt'
              : 'demo.txt'
        update({
          sessionUpdate: 'tool_call',
          toolCallId: 'tool-1',
          kind: 'edit',
          title: 'Edit',
          status: 'pending',
          rawInput: {
            path,
            newText: 'body',
            ...(mode === 'multiple' ? { file_path: 'other.txt' } : {}),
            ...(mode === 'extra' ? { command: 'echo no' } : {}),
          },
        })
        send({
          id: 'permission',
          method: 'session/request_permission',
          params: {
            sessionId,
            toolCall: { toolCallId: mode === 'mismatch' ? 'other' : 'tool-1' },
            options: [
              { kind: 'allow_always', optionId: 'all' },
              { kind: 'reject_once', optionId: 'no' },
              ...(mode === 'always' ? [] : [{ kind: 'allow_once', optionId: 'yes' }]),
            ],
          },
        })
      } else if (method === 'session/cancel' && mode !== 'ignore-cancel') {
        const acknowledge = () => send({ id: 3, result: { stopReason: 'cancelled' } })
        if (mode === 'delayed-cancel') {
          setTimeout(acknowledge, 1600)
        } else {
          acknowledge()
        }
      } else if (id === 'permission') {
        const yes = result.outcome.optionId === 'yes'
        if (yes) {
          fs.writeFileSync('demo.txt', 'body')
        }
        chunk(yes ? '写入' : '拒绝')
        finish()
      }
    })
}
const handshake = { protocol: 'ACP 1', version: '1.2.3', loadSession: true }
async function run(mode, change = () => {}) {
  const state = fixture(server, mode)
  change(state)
  const result = await api.runAcp(state.node, { ...state.run, handshake })
  return { ...state, result }
}
test('U09 ACP 在 UTF-8 中间拆包，不在检测阶段创建会话，拒绝错误版本或混入日志', async () => {
  const { node, log } = fixture(server)
  assert.deepEqual(await api.probeAcp(node), handshake)
  assert.equal(JSON.parse(readFileSync(log)).method, 'initialize')
  await assert.rejects(api.probeAcp(fixture(server, 'version').node), /unsupportedVersion/)
  await assert.rejects(api.probeAcp(fixture(server, 'malformed').node))
})
test('U09 ACP 全程绑定同一会话，只允许本次审批，普通文本与增量都不包含工具和历史', async () => {
  const s = await run('normal', (s) => (s.run.session = 'session-1'))
  assert.deepEqual(s.saved, ['session-1'])
  assert.deepEqual(s.events, ['开始', '写入'])
  assert.deepEqual(s.result, {
    state: 'completed',
    answer: { outcome: 'answer', text: '开始写入' },
  })
  assert.equal(s.prompts.length, 1)
  assert.equal(readFileSync(join(s.root, 'demo.txt'), 'utf8'), 'body')
  const frames = readFileSync(s.log, 'utf8')
    .trim()
    .split('\n')
    .map((x) => JSON.parse(x))
  assert.equal(frames[1].method, 'session/load')
  assert.deepEqual(frames[1].params, { sessionId: 'session-1', cwd: s.root, mcpServers: [] })
  assert.equal(frames[3].result.outcome.optionId, 'yes')
})
test('U09 ACP 拒绝、工具编号不符、目录外路径及仅长期批准都不能写入', async () => {
  for (const mode of ['deny', 'mismatch', 'escape', 'always', 'multiple', 'extra', 'ambiguous']) {
    const state = await run(mode)
    assert.equal(state.result.answer?.text, '开始拒绝')
    assert.equal(state.prompts.length, mode === 'deny' ? 1 : 0)
    assert.equal(existsSync(join(state.root, 'demo.txt')), false)
  }
})
test('U09 ACP 拒绝悬空链接、硬链接与审批等待中被替换的目标', unix, async () => {
  for (const mode of ['symlink', 'hardlink', 'replaced']) {
    const state = await run(mode, (s) => {
      const file = join(s.root, 'demo.txt')
      const outside = join(s.dir, 'elsewhere.txt')
      if (mode === 'symlink') {
        symlinkSync(outside, file)
      } else if (mode === 'hardlink') {
        writeFileSync(outside, '不能修改')
        linkSync(outside, file)
      } else {
        s.input.approve = async () => {
          symlinkSync(outside, file)
          return true
        }
      }
    })
    assert.equal(state.result.answer?.text, '开始拒绝')
    const outside = join(state.dir, 'elsewhere.txt')
    if (mode === 'hardlink') {
      assert.equal(readFileSync(outside, 'utf8'), '不能修改')
    } else {
      assert.equal(existsSync(outside), false)
    }
  }
})
test('U09 ACP 审批中撤销会拒绝工具，仍以原会话的取消回执确认停止', async () => {
  const state = await run('cancel-approval', (s) => {
    s.input.approve = async () => {
      s.controller.abort()
      return true
    }
  })
  assert.equal(state.result.state, 'cancelled')
  assert.equal(existsSync(join(state.root, 'demo.txt')), false)
})
test('U09 ACP 撤销时发送 session/cancel，只有收到原提示的取消回执才返回已取消', async () => {
  for (const mode of ['cancel', 'ignore-cancel']) {
    const state = await run(mode, (s) => (s.input.emit = () => s.controller.abort()))
    assert.equal(state.result.state, mode === 'cancel' ? 'cancelled' : 'unknown')
    assert.match(readFileSync(state.log, 'utf8'), /session\/cancel/)
  }
})
test('U09 ACP 清理模型连接期间延迟 1.6 秒返回原轮次停止回执，等待确认后结束', async () => {
  const state = await run('delayed-cancel', (s) => (s.input.emit = () => s.controller.abort()))
  assert.equal(state.result.state, 'cancelled')
  assert.match(readFileSync(state.log, 'utf8'), /session\/cancel/)
})

test('U09 ACP 拒绝乱序响应，区分待登录、派发后进程崩溃和其他会话串入', async () => {
  for (const [mode, status] of [
    ['order', 'failed'],
    ['auth', 'authRequired'],
    ['crash', 'unknown'],
    ['other', 'unknown'],
  ]) {
    const s = await run(mode)
    assert.equal(s.result.state, status)
    assert.deepEqual(s.events, [])
  }
})
test('U09 自定义 ACP 从注册到试跑不允许消息指定命令，仅给确认过的空白目录和实例代理', async () => {
  const s = fixture(server, 'network')
  let registry
  const programs = api.createProgramDrivers({
    resolve: (ctx, ref) => registry.resolve(ctx, ref),
    codexHome: s.home,
    network: async (ref) => ({ HTTPS_PROXY: 'http://' + ref, SHOULD_NOT_LEAK: 'secret' }),
  })
  registry = api.createAgentRegistry({
    drivers: programs.drivers,
    authorizeSettings: (ctx) => ctx === s.owner,
    confirm: async () => true,
  })
  const definition = {
    kind: 'acp',
    source: 'custom',
    label: '兼容程序',
    networkRef: 'proxy.example',
    path: process.execPath,
    args: [s.cli, 'argument; not shell'],
  }
  const { agentRef } = registry.settings.register(s.owner, definition)
  assert.equal((await registry.settings.probe(s.owner, agentRef)).status, 'localOnly')
  assert.equal(await registry.resolve({ ...s.owner, entry: 'phone' }, agentRef), undefined)
  const live = await registry.resolve(s.owner, agentRef)
  s.input.req.agentRef = agentRef
  s.input.access.agent = live
  assert.equal(
    (await programs.run(s.input)).answer.text,
    'http://proxy.example|empty|argument; not shell'
  )
  writeFileSync(join(s.root, 'existing.txt'), 'existing')
  assert.equal((await programs.run(s.input)).state, 'rejected')
  registry.settings.setEnabled(s.owner, agentRef, false)
  assert.equal((await programs.run(s.input)).state, 'rejected')
})

test('U09 ACP 只有经实测并接入本机绑定的实例能给群恢复会话，拒绝外部原生编号', async () => {
  const s = fixture(server)
  const context = { ...s.owner, entry: 'group', scopeId: 'room' }
  let registry
  const saved = []
  const programs = api.createProgramDrivers({
    resolve: (ctx, ref) => registry.resolve(ctx, ref),
    codexHome: s.home,
    verified: async (target, actual) => {
      assert.equal(target.definition.kind, 'acp')
      assert.deepEqual(actual, handshake)
      return { delegation: true, fileApproval: true, resume: true }
    },
    nativeSession: async (input, ref) => {
      assert.deepEqual(input.ctx, context)
      if (ref === 'registered-binding') {
        return 'session-1'
      }
    },
    saveNativeSession: async (input, nativeId) => {
      saved.push([input.ctx, input.req.requestId, nativeId])
    },
  })
  registry = api.createAgentRegistry({
    drivers: programs.drivers,
    authorizeSettings: (ctx) => ctx === s.owner,
    confirm: async () => true,
  })
  const { agentRef } = registry.settings.register(s.owner, {
    kind: 'acp',
    source: 'custom',
    label: '测试',
    networkRef: 'direct',
    path: process.execPath,
    args: [s.cli],
  })
  assert.equal((await registry.settings.probe(s.owner, agentRef)).status, 'ready')
  s.input.ctx = context
  s.input.req.agentRef = agentRef
  s.input.access.agent = await registry.resolve(context, agentRef)
  assert.ok(s.input.access.agent.features.includes('resume'))
  s.input.req.sessionRef = 'session-1'
  assert.equal((await programs.run(s.input)).state, 'rejected')
  assert.deepEqual(saved, [])
  s.input.req.sessionRef = 'registered-binding'
  assert.equal((await programs.run(s.input)).state, 'completed')
  assert.deepEqual(saved, [[context, s.input.req.requestId, 'session-1']])
  const requests = readFileSync(s.log, 'utf8')
    .trim()
    .split('\n')
    .map((row) => JSON.parse(row))
  assert.deepEqual(
    requests.filter((row) => row.method === 'session/load').map((row) => row.params.sessionId),
    ['session-1']
  )
})

test('ACP 纯文字会话遇到工具调用立即拒绝，不审批也不写入', async () => {
  const state = fixture(server, 'normal')
  const result = await api.runAcp(state.node, { ...state.run, handshake }, true)
  assert.notEqual(result.state, 'completed')
  assert.equal(result.answer, undefined)
  assert.equal(state.prompts.length, 0)
  assert.equal(existsSync(join(state.root, 'demo.txt')), false)
})
