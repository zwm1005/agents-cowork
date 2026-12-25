import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSync } from 'esbuild'

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-drivers-')))
after(() => rmSync(dir, { recursive: true, force: true }))
const outfile = join(dir, 'drivers.cjs')
buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents:
      "export * from './src/agents/adapters/codex'; export * from './src/agents/adapters/dsh'",
  },
  platform: 'node',
  bundle: true,
  target: 'node22',
  outfile,
})
const { createCodexAdapter, createCodexProgramAdapter, createDshAdapter } = createRequire(
  import.meta.url
)(outfile)
const agentRef = 'host-agent'
const workRoot = join(dir, 'workspace')
mkdirSync(workRoot)
const workspaceRef = 'workspace-ref'
const features = ['start', 'image', 'approval', 'resume']
const control = () => ({
  runId: 'run',
  signal: AbortSignal.timeout(10000),
  validate: async () => {},
})
function request(kind = 'codex', req = {}) {
  const agent = { agentRef, kind, features, label: kind }
  return {
    ...control(),
    ctx: { principal: 'AABBCCDD', entry: 'group', scopeId: 'team', grantRevision: 1 },
    access: {
      agent,
      allowed: features,
      identity: 'identity',
      mode: 'local',
      workspaceRef,
      root: workRoot,
      ...(kind === 'dsh' ? { dshFingerprint: 'dsh-project' } : {}),
    },
    req: {
      agentRef,
      target: 'local',
      requestId: 'question',
      workspaceRef,
      text: '检查目录',
      ...req,
    },
    approve: async () => false,
    emit: () => {},
  }
}
function analysis(purpose, extra = {}) {
  return {
    ...control(),
    agentRef,
    req: { purpose, requestId: 'analysis', text: '检查项目', ...extra },
  }
}
const answer = { outcome: 'completed', summary: '成功' }
const decision = { intent: 'task', question: '', chatReply: '' }

test('U05 四种隔离请求只调用隔离执行器，区分分类结果和分析结果，进度回调保持不变', async () => {
  const calls = []
  const stage = () => {}
  const adapter = createCodexAdapter({
    agentRef,
    infer: async () => assert.fail('不允许启动正式线程'),
    isolated: async (...args) => {
      calls.push(args)
      return args[0] === 'review' ? decision : answer
    },
  })
  const history = [{ question: '上次问题', reply: '上次回复' }]
  const snippets = ['项目片段']
  const references = ['已完成结果']
  const message = '检查项目'
  for (const [purpose, fields, mode, expected] of [
    ['intent', { history, projectMode: true }, 'review', { message, history, projectMode: true }],
    ['groupRead', { history, snippets }, 'work', { message, history, snippets }],
    ['boardDraft', {}, 'work', { message, snippets: [] }],
    [
      'incoming',
      { history, references, snippets },
      'incoming',
      { message, history, references, snippets },
    ],
  ]) {
    const input = analysis(purpose, fields)
    assert.deepEqual(await adapter.analyze(input, stage), mode === 'review' ? decision : answer)
    assert.deepEqual(calls.at(-1), [mode, expected, input.signal, undefined, stage])
  }
  for (const input of [
    analysis('incoming', { imageRef: 'image' }),
    analysis('boardDraft', { history }),
    analysis('groupRead', { root: workRoot }),
    { ...analysis('groupRead'), agentRef: 'other' },
  ]) {
    await assert.rejects(adapter.analyze(input))
  }
  assert.equal(calls.length, 4)
})

test('U05 不接受错误分类、越界输出、失效图片引用或未授权的分析结果', async () => {
  let result = answer
  const adapter = createCodexAdapter({
    agentRef,
    infer: async () => result,
    image: async () => '/private/image',
  })
  await assert.rejects(adapter.analyze(analysis('intent')))
  await assert.rejects(adapter.analyze(analysis('intent', { imageRef: 'demo' })))
  result = { ...answer, raw: '禁止回传' }
  await assert.rejects(adapter.analyze(analysis('boardDraft')))
  result = decision
  await assert.rejects(adapter.analyze(analysis('incoming')))
  const input = analysis('groupRead')
  let valid = true
  input.validate = async () => {
    if (!valid) {
      throw Error('撤权')
    }
  }
  const late = createCodexAdapter({
    agentRef,
    infer: async () => {
      valid = false
      return answer
    },
  })
  await assert.rejects(late.analyze(input), /撤权/)
})

test('U05 正式任务只从受信解析器读取图片与末轮，回执通过后保存续聊绑定', async () => {
  const image = 'data:image/png;base64,QQ=='
  const resume = { threadId: 'original', turnId: 'old-turn' }
  const completed = { threadId: 'original', turnId: 'new-turn' }
  const remembered = []
  const calls = []
  const adapter = createCodexAdapter({
    agentRef,
    session: async (_input, ref) => (ref === 'session' ? resume : undefined),
    image: async (_input, ref) => (ref === 'image' ? image : undefined),
    completed: async (_input, target) => remembered.push(target),
    infer: async (mode, payload, _signal, task) => {
      calls.push({ mode, payload, root: task.root, device: task.device, resume: task.resume })
      task.started('original')
      task.completed(completed)
      return { outcome: 'completed', summary: '请补充 · 要使用哪个版本？' }
    },
  })
  const input = request('codex', {
    sessionRef: 'session',
    imageRef: 'image',
    text: '检查 token=neverReveal',
  })
  assert.deepEqual(await adapter.run(input), {
    state: 'inputRequired',
    answer: { outcome: 'clarify', text: '要使用哪个版本？' },
  })
  assert.deepEqual(remembered, [completed])
  assert.deepEqual(calls, [
    {
      mode: 'work',
      root: workRoot,
      device: input.ctx.principal,
      resume,
      payload: { message: '检查 token=[凭据1]', image },
    },
  ])
  for (const req of [
    { agentRef: 'other' },
    { workspaceRef: 'another' },
    { sessionRef: 'raw-thread' },
    { imageRef: 'file' },
  ]) {
    assert.equal((await adapter.run(request('codex', req))).state, 'rejected')
  }
  assert.equal(calls.length, 1)
})

test('U05 正式线程缺少末轮时保持未知，撤权或交叉线程回执不写绑定', async () => {
  const remembered = []
  let valid = true
  let mode = 'missing'
  const adapter = createCodexAdapter({
    agentRef,
    completed: async (_input, target) => remembered.push(target),
    infer: async (_mode, _payload, _signal, task) => {
      task.started('thread')
      if (mode !== 'missing') {
        task.completed({ threadId: mode === 'cross' ? 'other' : 'thread', turnId: 'turn' })
        valid = false
      }
      return answer
    },
  })
  const input = request()
  input.validate = async () => {
    if (!valid) {
      throw Error('撤权')
    }
  }
  assert.equal((await adapter.run(input)).state, 'unknown')
  mode = 'cross'
  await assert.rejects(adapter.run(input), /末轮/)
  mode = 'revoked'
  await assert.rejects(adapter.run(input), /撤权/)
  assert.deepEqual(remembered, [])
})

// 仅回放 stdio 请求。没有安装桌面版或登录模型也应通过。
function cli() {
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')
  const cwd = process.cwd()
  const threadId = 'fixture-thread'
  const turnId = 'fixture-turn'
  let readOnly = false
  function done(text) {
    send({
      method: 'item/completed',
      params: { threadId, turnId, item: { type: 'agentMessage', text } },
    })
    send({
      method: 'turn/completed',
      params: { threadId, turn: { id: turnId, status: 'completed' } },
    })
  }
  require('node:readline')
    .createInterface({ input: process.stdin })
    .on('line', (line) => {
      const { id, method, params, result } = JSON.parse(line)
      if (method === 'initialize') {
        send({ id, result: {} })
      } else if (method === 'project/list') {
        send({ id, result: { data: [] } })
      } else if (method === 'thread/start') {
        readOnly = params.ephemeral
        send({
          id,
          result: {
            cwd,
            thread: { id: threadId, cwd, ephemeral: readOnly },
            isolatedDynamicTools: true,
            runtimeWorkspaceRoots: [],
            instructionSources: [],
            approvalPolicy: 'never',
            sandbox: { type: 'readOnly', networkAccess: false },
          },
        })
      } else if (method === 'turn/start') {
        send({ id, result: { turn: { id: turnId } } })
        if (readOnly) {
          done(JSON.stringify({ outcome: 'completed', summary: '隔离成功' }))
        } else {
          send({
            id: 91,
            method: 'item/commandExecution/requestApproval',
            params: {
              threadId,
              turnId,
              cwd,
              command: 'fixture-no-execution',
            },
          })
        }
      } else if (id === 91) {
        done(result.decision)
      }
    })
}

test(
  'U05 独立 CLI 使用 appRunner 启动夹具，空项目列表可执行，逐次审批与隔离分析互不混用',
  {
    skip: process.platform === 'win32',
  },
  async () => {
    const home = join(dir, 'home')
    const binary = join(dir, 'fixture.cjs')
    mkdirSync(home)
    writeFileSync(binary, '#!' + process.execPath + '\n' + cli.toString() + '\ncli()\n', {
      mode: 0o700,
    })
    let located = 0
    const adapter = createCodexProgramAdapter({
      agentRef,
      home,
      locate: async () => {
        located++
        return binary
      },
      network: async () => ({}),
    })
    const prompts = []
    for (const allowed of [false, true]) {
      const input = request()
      input.approve = async (summary) => {
        prompts.push(summary)
        return allowed
      }
      const result = await adapter.run(input)
      assert.equal(result.answer.text, allowed ? 'accept' : 'decline')
    }
    assert.equal((await adapter.analyze(analysis('incoming'))).summary, '隔离成功')
    assert.equal(prompts.length, 2)
    assert.ok(prompts.every((text) => text.includes('fixture-no-execution')))
    assert.equal(located, 3)
  }
)

function harness(run, history) {
  return createDshAdapter({
    agentRef,
    history,
    resolve: async () => ({
      binary: 'unused',
      home: dir,
      run,
      catalog: {
        list: async () => ({
          owner: 'dsh-owner',
          projects: [{ id: 'dsh:one', fingerprint: 'dsh-project', roots: [workRoot] }],
        }),
        validateTarget: async (scope, id, root) => {
          assert.deepEqual(scope, { owner: 'dsh-owner', projects: ['dsh-project'] })
          assert.equal(id, 'dsh:one')
          assert.equal(root, workRoot)
        },
      },
    }),
  })
}
test('U06 真实 dshGroup 路径每轮新会话、仅传已授权的脱敏历史，拒绝非文件审批', async () => {
  const prompts = []
  const turns = []
  const adapter = harness(
    async (job) => {
      await job.validate()
      turns.push(job)
      assert.equal(await job.approve({ kind: 'command', title: '命令', detail: '拒绝' }), false)
      assert.equal(await job.approve({ kind: 'file', title: '文件', detail: '修改代码' }), true)
      job.onText('测试完成')
    },
    async () => [{ question: 'password=private', reply: '已收到' }]
  )
  const input = request('dsh', { text: 'API_KEY=hidden' })
  input.approve = async (summary) => {
    prompts.push(summary)
    return true
  }
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await adapter.run(input), {
      state: 'completed',
      answer: { outcome: 'answer', text: '测试完成' },
    })
  }
  assert.equal(prompts.length, 2)
  for (const job of turns) {
    assert.equal(job.cwd, workRoot)
    assert.equal(job.threadId, undefined)
    assert.equal(job.text.includes('private'), false)
    assert.equal(job.text.includes('hidden'), false)
    assert.ok(job.text.includes('已收到'))
  }
})
test('U06 DSH 指纹、消息长度、图片、个人会话、助手或入口不符时不派单', async () => {
  const adapter = harness(async () => assert.fail('不应启动'))
  for (const req of [
    { text: '字'.repeat(4001) },
    { imageRef: 'photo' },
    { sessionRef: 'personal' },
    { agentRef: 'other' },
  ]) {
    assert.equal((await adapter.run(request('dsh', req))).state, 'rejected')
  }
  const phone = request('dsh')
  phone.ctx.entry = 'phone'
  assert.equal((await adapter.run(phone)).state, 'rejected')
  const changed = request('dsh')
  changed.access.dshFingerprint = 'other'
  await assert.rejects(adapter.run(changed), /工作区/)
})
test('U06 本机试跑 DSH 只在匹配的项目中创建新会话，文件动作交给电脑主人按次确认', async () => {
  const calls = []
  const approvals = []
  const adapter = harness(async (job) => {
    calls.push(job)
    await job.validate()
    assert.equal(await job.approve({ kind: 'command', title: '命令', detail: '拒绝' }), false)
    assert.equal(await job.approve({ kind: 'file', title: '文件', detail: '试写' }), false)
    job.onText('已完成试跑')
  })
  const local = request('dsh')
  local.ctx = { entry: 'local', scopeId: agentRef, principal: 'owner', grantRevision: 1 }
  local.approve = async (summary) => {
    approvals.push(summary)
    return false
  }
  assert.deepEqual(await adapter.run(local), {
    state: 'completed',
    answer: { outcome: 'answer', text: '已完成试跑' },
  })
  assert.deepEqual(approvals, ['文件\n' + workRoot + '\n试写'])
  assert.equal(calls[0].cwd, workRoot)
  assert.equal(calls[0].threadId, undefined)
  for (const updates of [
    { access: { ...local.access, dshFingerprint: undefined } },
    { req: { ...local.req, sessionRef: 'private' } },
    { req: { ...local.req, imageRef: 'file' } },
    { req: { ...local.req, workspaceRef: 'other' } },
  ]) {
    assert.equal((await adapter.run({ ...local, ...updates })).state, 'rejected')
  }
  await assert.rejects(
    adapter.run({ ...local, access: { ...local.access, dshFingerprint: 'changed' } }),
    /工作区/
  )
  assert.equal(calls.length, 1)
})
test('U06 DSH 内部标记只在驱动边界解析，撤权后审批不能完成', async () => {
  for (const [raw, outcome] of [
    ['COWORK_CHAT 收到啦', 'chat'],
    ['COWORK_CHAT', undefined],
    ['COWORK_MANUAL', 'manual'],
    ['请补充 · 什么版本？', 'clarify'],
    ['COWORK_CHAT https://example.org', 'manual'],
  ]) {
    const adapter = harness(async (job) => job.onText(raw))
    const result = await adapter.run(request('dsh'))
    assert.equal(result.answer?.outcome, outcome)
    assert.ok(!result.answer?.text.includes('COWORK_'))
  }
  const input = request('dsh')
  let valid = true
  input.validate = async () => {
    if (!valid) {
      throw Error('已撤权')
    }
  }
  input.approve = async () => {
    valid = false
    return true
  }
  const adapter = harness(async (job) => {
    await job.approve({ kind: 'file', title: '文件', detail: '修改' })
    assert.fail('不可继续执行')
  })
  await assert.rejects(adapter.run(input), /已撤权/)
})
