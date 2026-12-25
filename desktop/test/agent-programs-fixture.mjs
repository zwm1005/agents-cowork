import { after } from 'node:test'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSync } from 'esbuild'

// 所有调用方都使用合成账号。网关优先读取启动环境，不能将测试机的凭据交给模拟程序。
for (const name of Object.keys(process.env)) {
  if (name.startsWith('ANTHROPIC_') || name.startsWith('CLAUDE_')) {
    delete process.env[name]
  }
}

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-cli-')))
after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 3 }))
const outfile = join(temp, 'test.cjs')
buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: ['registry', 'discovery', 'adapters/acp', 'adapters/claude', 'adapters/programs']
      .map((name) => "export * from './src/agents/" + name + "'")
      .join('\n'),
  },
  outfile,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
})
export const api = createRequire(import.meta.url)(outfile)
export const unix = { skip: process.platform === 'win32', timeout: 12000 }

export function fixture(server, mode = 'normal') {
  const dir = mkdtempSync(join(temp, 'case-'))
  const root = join(dir, '承载目录')
  const home = join(dir, 'home')
  mkdirSync(root)
  mkdirSync(home)
  const cli = join(dir, 'fixture.cjs')
  const log = join(dir, 'log')
  writeFileSync(
    cli,
    '#!' +
      process.execPath +
      '\n(' +
      server.toString() +
      ')(' +
      JSON.stringify(mode) +
      ',' +
      JSON.stringify(log) +
      ')\n',
    { mode: 0o700 }
  )
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(7000)])
  const env = { HOME: home, PATH: '/bin:/usr/bin', SystemRoot: process.env.SystemRoot }
  const launch = { executable: cli, args: [], env, cwd: root, signal }
  const node = { ...launch, executable: process.execPath, args: [cli] }
  const events = []
  const prompts = []
  const saved = []
  const agentRef = 'instance'
  const workspaceRef = 'workspace'
  const owner = { entry: 'local', principal: 'user', grantRevision: 1, scopeId: 'local' }
  const features = ['start', 'stream', 'cancel', 'approval', 'resume']
  const input = {
    runId: 'run',
    signal,
    ctx: owner,
    req: { agentRef, requestId: 'q', target: 'local', workspaceRef, text: '母语测试' },
    access: {
      mode: 'local',
      root,
      workspaceRef,
      identity: 'test',
      agent: { agentRef, label: 'agent', kind: 'acp', features },
      allowed: features,
    },
    async validate() {
      signal.throwIfAborted()
    },
    emit(text) {
      events.push(text)
    },
    async approve(summary) {
      prompts.push(summary)
      return mode !== 'deny'
    },
  }
  const run = { input, fileApproval: true, save: async (id) => saved.push(id) }
  return {
    dir,
    root,
    home,
    log,
    cli,
    controller,
    launch,
    node,
    events,
    prompts,
    saved,
    input,
    owner,
    run,
  }
}

export function codex(mode, log) {
  const fs = require('node:fs')
  const send = (data) => process.stdout.write(JSON.stringify(data) + '\n')
  const cwd = process.cwd()
  require('node:readline')
    .createInterface({ input: process.stdin })
    .on('line', (line) => {
      const { method, id, params } = JSON.parse(line)
      fs.appendFileSync(
        log,
        JSON.stringify({ method, cwd, env: process.env.CODEX_HOME, params }) + '\n'
      )
      if (method === 'initialize') {
        send({
          id,
          result: {
            userAgent: mode === 'invalid' ? 'incompatible' : 'codex_cli_rs/0.131.0 (test)',
          },
        })
      } else if (method === 'project/list') {
        send({ id, result: { data: [] } })
      } else if (method === 'thread/start') {
        send({
          id,
          result: {
            thread: { id: 'thread', ephemeral: params.ephemeral },
            ...(params.isolatedDynamicTools
              ? { isolatedDynamicTools: true, runtimeWorkspaceRoots: [], instructionSources: [] }
              : {}),
            cwd,
            approvalPolicy: 'never',
            sandbox: { type: 'readOnly', networkAccess: false },
          },
        })
      } else if (method === 'turn/start') {
        const threadId = params.threadId
        const turnId = 'turn'
        const text = params.outputSchema
          ? params.outputSchema.properties?.intent
            ? JSON.stringify({ intent: 'task', question: '', chatReply: '' })
            : JSON.stringify({ outcome: 'completed', summary: '只读分析' })
          : '正式执行'
        send({ id, result: { turn: { id: turnId } } })
        send({
          method: 'item/completed',
          params: { threadId, turnId, item: { type: 'agentMessage', text } },
        })
        send({
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: 'completed' } },
        })
      }
    })
}
