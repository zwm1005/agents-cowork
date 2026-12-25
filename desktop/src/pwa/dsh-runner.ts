import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, parse, isAbsolute } from 'node:path'
import { DshFeed, dshProvider } from '../mobile/dsh-catalog'
import { RunnerError, type RunInput } from './codex-runner'
import { dshRpc } from './dsh-rpc'
import type { NetworkProvider } from '../codex-network'
import { visible } from './visible'

// 仅作用于当前 SDK 子进程。禁用自动接收其他任务、代码执行、代理、网络工具和设置覆盖。
const disabled = [
  'schedule',
  'tool-schedule',
  'tool-plugin-manager',
  'tool-cordis',
  'tool-working-directory',
  'tool-agent-team',
  'tool-subagent',
  'tool-subagent-fork',
  'tool-subagent-control',
  'tool-workflow',
  'tool-web',
  'mcp-resources',
  'tool-ask-user',
  'tool-office',
  'tool-goal',
  'tool-skill',
  'ptc-runtime',
  'workflow-ptc',
  'llm-pi-ai',
  'session-telemetry-otel',
  'session-log-deepseek',
  'goal-round-driver',
  'plan-mode',
  'file-reference-local',
  'tool-fs-search',
  'present',
  'tool-jobs',
  'tool-todo',
  'tool-bash',
  'tool-pwsh',
  'agent-instructions',
  'skill-filesystem',
  'skill-office',
  'settings',
  'workspace',
  'connection',
]

// Harness 的文件沙箱默认允许跨目录读取。通过官方工具策略钩子在执行前限制实际参数。
// 先过滤并要求 SDK 单次审批，审批返回后 guard 再次核对路径和参数，拒绝后续权限放宽。
const guard = String.raw`
import { createHash } from 'node:crypto'
import { lstatSync, realpathSync, opendirSync, writeFileSync } from 'node:fs'
import { resolve, relative, sep } from 'node:path'

export const inject = ['tools']
export function apply(ctx, { cwd, sessionId }) {
  const denied = 'CoWork only permits reading and reviewing file edits in this workspace.'
  const pending = new WeakMap()
  const digest = (exec) => createHash('sha256').update(JSON.stringify(exec.arguments)).digest('hex')
  function hidden(part) {
    return part.startsWith('.') || /^(?:id_(?:rsa|ed25519)|credentials?|secrets?)(?:\.|$)|\.(?:pem|key|p12)$/i.test(part)
  }
  function allowed(exec) {
    if (exec.agent?.session?.id !== sessionId || exec.parent || exec.host ||
        !['read', 'write', 'edit', 'list_files'].includes(exec.name)) {
      return false
    }
    const args = exec.arguments
    if (typeof args?.file_path !== 'string' || !args.file_path ||
        args.sandbox_permissions !== undefined || args.justification !== undefined ||
        /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(args.file_path) ||
        args.file_path.startsWith('~') || args.file_path.split(sep).includes('..')) {
      return false
    }
    if (process.platform === 'win32') {
      const raw = args.file_path
      if (/^[\\/]|^[a-z]:(?![\\/])/i.test(raw)) {
        return false
      }
      const pieces = raw.replace(/^[a-z]:[\\/]/i, '').split(/[\\/]/)
      if (pieces.some(part => part !== '.' && (hidden(part) || /[:*?"<>|]|[. ]$/.test(part) ||
          /^(?:aux|con|prn|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?:\.|$)/i.test(part)))) {
        return false
      }
    }
    const file = resolve(cwd, args.file_path)
    if (realpathSync.native(cwd) !== cwd) {
      return false
    }
    if (file === cwd) {
      return exec.name === 'list_files'
    }
    const parts = relative(cwd, file).split(sep)
    if (!file.startsWith(cwd + sep) || parts.some(hidden)) {
      return false
    }
    let cursor = cwd
    for (const part of parts) {
      cursor = resolve(cursor, part)
      const stat = lstatSync(cursor, {throwIfNoEntry:false})
      if (!stat) {
        return exec.name === 'write'
      }
      if ((process.platform === 'win32' && realpathSync.native(cursor) !== cursor) ||
          stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) {
        return false
      }
    }
    return true
  }
  // 只允许逐级列出项目目录，不通过任意 shell 进行搜索。
  ctx.tools.register({
    name: 'list_files',
    description: 'List one workspace directory, using "." for the root. Hidden files and links omitted.',
    parameters: { type:'object', properties:{file_path:{type:'string'}}, required:['file_path'] },
    output: {schema:{type:'string'}, render:(_args,value)=>[{type:'text',text:value}]},
    async execute({file_path}) {
      const dir = opendirSync(resolve(cwd, file_path))
      const names = []
      try {
        let item
        while ((item = dir.readSync())) {
          if (!hidden(item.name) && (item.isFile() || item.isDirectory())) {
            names.push(item.name + (item.isDirectory() ? '/' : ''))
          }
          if (names.length === 300) {
            names.push('[目录已截断]')
            break
          }
        }
      } finally {
        dir.closeSync()
      }
      return JSON.stringify(names)
    }
  })
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!allowed(exec)) {
      return {kind:'deny', reason:denied}
    }
    const decision = await next()
    if (decision.kind !== 'allow') {
      return decision
    }
    const hash = digest(exec)
    pending.set(exec, hash)
    return ['read', 'list_files'].includes(exec.name) ? decision : {kind:'ask',reason:'CoWork ' + hash}
  })
  ctx.tools.guard(exec => {
    const match = pending.get(exec) === digest(exec)
    pending.delete(exec)
    if (!match || !allowed(exec)) {
      return denied
    }
  })
  writeFileSync(new URL('./ready', import.meta.url), sessionId, {flag:'wx', mode:0o600})
}
`

function patch(directory: string, cwd: string, sessionId: string) {
  const name = join(directory, 'cowork.mjs')
  const file = join(directory, 'restrict.yml')
  const policy = [
    ...disabled.map((id) => ({ id, disabled: true })),
    { id: 'tool-fs', config: { readImage: false, applyPatch: false } },
    { insert: [{ id: 'cowork-guard', name, config: { cwd, sessionId } }] },
  ]
  writeFileSync(name, guard, { mode: 0o600 })
  writeFileSync(file, JSON.stringify(policy), { mode: 0o600 })
  return file
}

type Change = { name: string; hash: string; detail: string }
function change(cwd: string, data: any): Change | undefined {
  if (
    !['write', 'edit'].includes(data.name) ||
    typeof data.arguments !== 'string' ||
    data.arguments.length > 12000
  ) {
    return
  }
  let args
  try {
    args = JSON.parse(data.arguments)
  } catch {
    return
  }
  if (typeof args?.file_path !== 'string' || args.sandbox_permissions || args.justification) {
    return
  }
  const file = relative(cwd, resolve(cwd, args.file_path))
  if (!file || isAbsolute(file) || file.startsWith('.')) {
    return
  }
  let detail: string
  if (data.name === 'write' && typeof args.content === 'string') {
    detail = '新建或覆盖文件 ' + file + '\n\n' + args.content
  } else if (
    data.name === 'edit' &&
    typeof args.old_string === 'string' &&
    typeof args.new_string === 'string' &&
    (args.replace_all === undefined || typeof args.replace_all === 'boolean')
  ) {
    detail =
      (args.replace_all ? '替换所有匹配项 ' : '替换一处 ') +
      file +
      '\n\n原文\n' +
      args.old_string +
      '\n\n替换为\n' +
      args.new_string
  } else {
    return
  }
  if (
    /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(detail) ||
    visible(detail, 12000) !== detail
  ) {
    return
  }
  return {
    name: data.name,
    detail,
    hash: createHash('sha256').update(JSON.stringify(args)).digest('hex'),
  }
}

async function run(q: RunInput, directory: string, getNetwork?: NetworkProvider) {
  const { cwd, signal } = q
  signal.throwIfAborted()
  if (
    !/^dsh:[\w-]{1,160}$/.test(q.projectId) ||
    !cwd ||
    cwd === parse(cwd).root ||
    realpathSync.native(cwd) !== cwd ||
    (q.threadId !== undefined && !/^[\w-]{1,160}$/.test(q.threadId))
  ) {
    throw new RunnerError('unsafe')
  }
  const network = (await getNetwork?.()) ?? {}
  await q.validate()
  signal.throwIfAborted()
  const provider = dshProvider(q.home)
  const sessionId = q.threadId ?? 'cowork-' + randomUUID()
  const changes = new Map<string, Change>()
  const feed = new DshFeed()
  let prompted = false
  let finished = false
  let turn: number | undefined
  let mode = '',
    preset = '',
    policy = ''
  const rpc = dshRpc(q, network, patch(directory, cwd, sessionId), async ({ method, params, id }) => {
    if (method === 'approval/request' && id !== undefined) {
      const item = changes.get(params?.callId)
      if (
        !item ||
        params?.sessionId !== sessionId ||
        params.toolName !== item.name ||
        params.reason !== 'CoWork ' + item.hash ||
        !turn ||
        finished
      ) {
        return { outcome: 'rejected' }
      }
      changes.delete(params.callId)
      await q.validate()
      const accepted = await q.approve({
        kind: 'file',
        title: 'DeepSeek Harness 请求修改工作区文件',
        detail: item.detail,
      })
      await q.validate()
      return { outcome: accepted && !signal.aborted ? 'allowed-once' : 'rejected' }
    }
    if (method !== 'session.event' || id !== undefined || params?.sessionId !== sessionId) {
      return
    }
    const { type, data } = params.event
    switch (type) {
      case 'permission/preset':
        preset = data.preset
        break
      case 'sandbox/mode':
        mode = data.mode
        break
      case 'approval/policy':
        policy = data.policy
        break
      case 'approval/asked':
      case 'approval/decided':
        if (turn && !finished) {
          feed.update(params.event)
          q.onMessages?.(feed.messages())
        }
        return
      case 'turn/start':
        if (!prompted || turn || !Number.isSafeInteger(data.turn) || data.turn < 1) {
          throw new RunnerError('conflict')
        }
        turn = data.turn
        q.onTurn?.(String(turn))
        return
      case 'turn/end':
        if (turn && turn === data.turn && data.reason?.kind === 'completed') {
          finished = true
        }
        return
      default:
        if (!turn || data?.turn !== turn || finished) {
          return
        }
        if (type === 'tool/call' && typeof data.callId === 'string') {
          const item = change(cwd, data)
          if (item && changes.size < 100) {
            changes.set(data.callId, item)
          }
        } else if (type === 'tool/result') {
          changes.delete(data.message?.toolCallId)
        } else if (type !== 'assistant/message') {
          return
        }
        feed.update(params.event)
        const rows = feed.messages()
        q.onMessages?.(rows)
        if (type === 'assistant/message') {
          const text = rows
            .filter((row) => !row.user && !row.activity)
            .map((row) => row.text)
            .join('\n\n')
          if (text) {
            q.onText(visible(text))
          }
        }
        return
    }
    if (
      prompted ||
      (mode && !['workspace-write', 'read-only'].includes(mode)) ||
      (preset && !['workspace-write', 'read-only'].includes(preset)) ||
      (policy && policy !== 'ask')
    ) {
      throw new RunnerError('unsafe')
    }
  })
  let completed = false
  try {
    const init = await rpc.request('initialize', {
      cwd,
      provider,
      model: 'deepseek-flash',
      approvalRequests: true,
    })
    if (
      init.serverInfo?.name !== 'deepseek-harness-sdk-runtime' ||
      !existsSync(join(directory, 'ready'))
    ) {
      throw new RunnerError('unsupported')
    }
    if (q.threadId) {
      await rpc.request('session/resume', { sessionId })
    }
    // 对新会话，get 会在第一条消息前创建持久记录。先核对账号、目录及权限，避免投递到错误项目。
    const result = await rpc.request('session/working-directory/get', { sessionId })
    if (
      result.cwd !== cwd ||
      (!q.threadId &&
        (mode !== 'workspace-write' || preset !== 'workspace-write' || policy !== 'ask'))
    ) {
      throw new RunnerError('unsafe')
    }
    q.onThread(sessionId)
    await q.validate()
    prompted = true
    // prompt 只投递文本，不分派 CLI 斜杠命令。回执仅表示入队，还需等待实际终态。
    const receipt = await rpc.request('session/prompt', {
      sessionId,
      contentBlocks: [{ type: 'text', text: q.text }],
    })
    if (!receipt.messageId) {
      throw new RunnerError('failed')
    }
    await rpc.request('session/wait', { sessionId })
    if (
      !finished ||
      !feed.messages().some((row) => !row.user && !row.activity && row.text.trim())
    ) {
      throw new RunnerError('failed')
    }
    await rpc.request('shutdown')
    completed = true
  } finally {
    await rpc.close(completed)
  }
}

export async function runDsh(q: RunInput, getNetwork?: NetworkProvider) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-dsh-'))
  try {
    await run(q, directory, getNetwork)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
