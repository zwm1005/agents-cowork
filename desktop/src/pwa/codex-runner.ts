import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { windowsEnvironment, windowsWorkspacePath } from '../windows-codex'
import { sameWorkspace, sharedOwnerMatches } from '../mobile/catalog'
import { openShared, type Shared } from './codex-shared'
import { dirname, join, relative, resolve, sep, parse as parsePath } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parse } from 'smol-toml'
import { codexNetwork, type NetworkProvider } from '../codex-network'
import { codexPermissions } from '../codex-permissions'
import { visible } from './visible'
import { ExecutionFeed } from './execution-feed'
import type { DisplayMessage } from './execution-types'
import type { Approval, RemoteJob } from './remote-types'

export type RunInput = {
  binary: string
  home: string
  cwd: string
  projectId: string
  threadId?: string
  submitBefore?: number
  forkTurnId?: string
  sharedOwner?: string
  legacy?: boolean
  text: string
  signal: AbortSignal
  onThread: (threadId: string) => void
  onSharedSubmit?: () => void
  onTurn?: (turnId: string) => void
  onSteer?: (steer: (text: string, clientId: string) => Promise<void>) => void
  onText: (text: string) => void
  onMessages?: (items: DisplayMessage[]) => void
  approve: (request: Omit<Approval, 'id' | 'expires'>) => Promise<boolean>
  onApprovalResolved?: () => void
  validate: () => Promise<void>
}

export class RunnerError extends Error {
  constructor(
    readonly code:
      | 'conflict'
      | 'thread_busy'
      | 'thread_active'
      | 'fork_changed'
      | 'delivery_unknown'
      | 'unsafe'
      | 'unavailable'
      | 'timeout'
      | 'failed'
      | 'unsupported',
    readonly busyReason?: RemoteJob['busyReason']
  ) {
    super(code)
  }
}

// 只有独立进程明确拒绝恢复同一条会话、尚未发送任何输入时，才可以尝试已有连接。
class WriterBusy extends RunnerError {
  constructor(readonly policy: Policy) {
    super('thread_busy')
  }
}

const disabled = [
  'goals',
  'view_image',
  'image_generation',
  'js_repl',
  'plugins',
  'hooks',
  'multi_agent',
  'multi_agent_v2',
  'apps',
  'memories',
  'code_mode',
  'shell_snapshot',
  'browser_use',
  'computer_use',
  'remote_plugin',
  'skill_mcp_dependency_install',
  'mcp_connection_sharing',
  'remote_control',
]
function args(home: string) {
  const file = join(home, 'config.toml')
  const config = existsSync(file) ? parse(readFileSync(file, 'utf8')) : {}
  const servers = Object.keys(config.mcp_servers ?? {})
  if (servers.some((k) => !/^[\w-]+$/.test(k))) {
    throw new RunnerError('unsafe')
  }
  const overrides = [
    'web_search="disabled"',
    'notify=[]',
    'agents.enabled=false',
    'shell_environment_policy.inherit="core"',
    ...disabled.map((key) => 'features.' + key + '=false'),
    ...servers.map((key) => 'mcp_servers.' + key + '.enabled=false'),
  ]
  return ['app-server', '--stdio', ...overrides.flatMap((value) => ['-c', value])]
}

// 手机端保持工具隔离。沙箱和审批策略由电脑决定。
function verifyConfig(config: any) {
  if (
    !config ||
    config.web_search !== 'disabled' ||
    config.notify?.length ||
    disabled.some((key) => config.features?.[key] !== false) ||
    Object.values(config.mcp_servers ?? {}).some((s: any) => s?.enabled !== false)
  ) {
    throw new RunnerError('unsafe')
  }
}

type Policy = {
  permissions?: string
  sandbox?: string
  approvalPolicy: unknown
  approvalsReviewer: string
  config?: { sandbox_workspace_write: Record<string, unknown> }
}

// 每次新建和续聊都读取当前桌面账号的选择。旧会话和手机请求均不能选择权限。
function desktopPolicy(home: string, { config, origins }: any): Policy {
  const selected: Partial<Policy> = codexPermissions(home, config)
  const profile = config.default_permissions
  const sandbox = config.sandbox_mode
  const review = {
    approvalPolicy: selected.approvalPolicy ?? config.approval_policy ?? 'on-request',
    approvalsReviewer: selected.approvalsReviewer ?? config.approvals_reviewer ?? 'user',
  }
  if (selected.permissions || selected.sandbox) {
    return { ...selected, ...review }
  }
  // 自定义配置按工作区解析。不能让项目文件自行指定完全访问或免审批。
  if (profile || sandbox || config.approval_policy || config.approvals_reviewer) {
    for (const key of [
      'default_permissions',
      'sandbox_mode',
      'approval_policy',
      'approvals_reviewer',
    ]) {
      if (
        origins?.[key]?.name?.type === 'project' &&
        !(key === 'sandbox_mode' && sandbox === 'read-only')
      ) {
        throw new RunnerError('unsafe')
      }
    }
    return profile
      ? { ...review, permissions: profile }
      : { ...review, sandbox: sandbox ?? 'read-only' }
  }
  // 尚未在桌面选过权限的旧安装沿用受限模式，不复用历史会话的完全访问。
  return {
    sandbox: 'workspace-write',
    approvalPolicy: 'untrusted',
    approvalsReviewer: 'user',
    config: {
      sandbox_workspace_write: {
        writable_roots: [],
        network_access: false,
        exclude_tmpdir_env_var: true,
        exclude_slash_tmp: true,
      },
    },
  }
}

function verifyPolicy(v: any, policy: Policy, cwd: string) {
  const reviewer = (name: string) => (name === 'guardian_subagent' ? 'auto_review' : name)
  const profile = policy.permissions
  const box = v.sandbox
  if (
    !isDeepStrictEqual(v.approvalPolicy, policy.approvalPolicy) ||
    reviewer(v.approvalsReviewer) !== reviewer(policy.approvalsReviewer) ||
    (profile && v.activePermissionProfile?.id !== profile) ||
    !box?.type
  ) {
    throw new RunnerError('unsafe')
  }
  // 命名配置由 App Server 按 ID 解析，旧版 sandbox 字段不能完整表达它的路径规则。
  if (profile && !profile.startsWith(':')) {
    return
  }
  const mode = profile?.slice(1) ?? policy.sandbox
  const expected = new Map([
    ['danger-full-access', 'dangerFullAccess'],
    ['read-only', 'readOnly'],
    ['workspace', 'workspaceWrite'],
    ['workspace-write', 'workspaceWrite'],
  ])
  if (!mode || expected.get(mode) !== box.type) {
    throw new RunnerError('unsafe')
  }
  if (
    (profile === ':read-only' || profile === ':workspace' || policy.config) &&
    (box.networkAccess !== false ||
      (box.type === 'workspaceWrite' &&
        (!Array.isArray(box.writableRoots) ||
          box.writableRoots.some((root: string) => !sameWorkspace(root, cwd)))))
  ) {
    throw new RunnerError('unsafe')
  }
  if (policy.config && (box.excludeTmpdirEnvVar !== true || box.excludeSlashTmp !== true)) {
    throw new RunnerError('unsafe')
  }
}

function verifyThread(v: any, q: RunInput, policy: Policy) {
  const t = v?.thread
  if (
    t?.status?.type === 'active' ||
    v?.initialTurnsPage?.data?.[0]?.status === 'inProgress' ||
    t?.turns?.at(-1)?.status === 'inProgress'
  ) {
    throw new RunnerError('thread_active')
  }
  if (
    !t?.id ||
    typeof t.id !== 'string' ||
    t.ephemeral !== false ||
    t.status?.type !== 'idle' ||
    t.canAcceptDirectInput === false ||
    (q.forkTurnId
      ? t.id === q.threadId || t.forkedFromId !== q.threadId
      : q.threadId && t.id !== q.threadId) ||
    (t.projectId !== q.projectId &&
      !(q.threadId && !q.forkTurnId && q.legacy && t.projectId === null)) ||
    !sameWorkspace(t.cwd, q.cwd) ||
    !sameWorkspace(v.cwd, q.cwd) ||
    v.runtimeWorkspaceRoots?.length !== 1 ||
    !sameWorkspace(v.runtimeWorkspaceRoots[0], q.cwd) ||
    t.environments?.some(
      (e: any) =>
        e.environmentId !== 'local' ||
        !sameWorkspace(e.cwd, q.cwd) ||
        e.runtimeWorkspaceRoots?.some((path: string) => !sameWorkspace(path, q.cwd))
    )
  ) {
    throw new RunnerError('unsafe')
  }
  verifyPolicy(v, policy, q.cwd)
  return t.id as string
}

const command = 'item/commandExecution/requestApproval'
const file = 'item/fileChange/requestApproval'
const permission = 'item/permissions/requestApproval'
type Review = Omit<Approval, 'id' | 'expires'>

// 对不存在的新文件从最近的现有父目录校验。拒绝链接、目录穿越与不可见字符。
function checkedPath(cwd: string, path: unknown) {
  if (process.platform === 'win32' && typeof path === 'string' && /^\\\\\?\\/.test(path)) {
    path = windowsWorkspacePath(path)
  }
  if (
    typeof path !== 'string' ||
    !path ||
    (process.platform === 'win32'
      ? path.split(/[\\/]/).some((part) => part === '..' || (part !== '.' && /[ .]$/.test(part))) ||
        path.replace(/^[a-z]:[\\/]/i, '').includes(':') ||
        /^[\\/]{2}/.test(path)
      : path.split(sep).includes('..')) ||
    /[\u0000-\u001f\u007f]/.test(path)
  ) {
    throw new RunnerError('unsafe')
  }
  const absolute = resolve(cwd, path)
  if (absolute !== cwd && !absolute.startsWith(cwd + sep)) {
    throw new RunnerError('unsafe')
  }
  let existing = absolute
  while (existing !== cwd && !lstatSync(existing, { throwIfNoEntry: false })) {
    existing = dirname(existing)
  }
  if (
    !sameWorkspace(realpathSync.native(existing), existing) ||
    !sameWorkspace(realpathSync.native(cwd), cwd)
  ) {
    throw new RunnerError('unsafe')
  }
  return relative(cwd, absolute) || '.'
}
function review(
  method: string,
  p: any,
  cwd: string,
  patches: Map<string, any[]>
): Review | undefined {
  if (!p.itemId || (p.environmentId != null && p.environmentId !== 'local')) {
    return
  }
  if (method === command) {
    if (
      p.kind !== 'command' ||
      !p.command ||
      typeof p.command !== 'string' ||
      // require_escalated 的 justification 在 RPC 中只体现为 reason。
      // 无法可靠区分普通说明和额外提权时，交给桌面端处理。
      p.reason != null ||
      p.networkApprovalContext ||
      p.additionalPermissions ||
      p.proposedNetworkPolicyAmendments?.length ||
      (p.availableDecisions && !p.availableDecisions.includes('accept'))
    ) {
      return
    }
    const dir = checkedPath(cwd, p.cwd)
    return {
      kind: 'command',
      title: '允许执行这条命令？',
      detail: [
        '仅批准本次。命令可能在沙箱外执行，可访问网络或修改工作区外的文件。',
        '工作目录（相对项目） ' + dir,
        '完整命令',
        p.command,
      ].join('\n'),
    }
  }
  if (method === file) {
    const changes = patches.get(p.itemId)
    if (!changes?.length || p.grantRoot != null) {
      return
    }
    const detail = changes
      .map((c) => {
        const name = checkedPath(cwd, c.path)
        const op = new Map([
          ['add', '新增'],
          ['update', '修改'],
          ['delete', '删除'],
        ]).get(c.kind?.type)
        if (!op || typeof c.diff !== 'string') {
          throw new RunnerError('unsafe')
        }
        const move = c.kind.move_path ? ' → ' + checkedPath(cwd, c.kind.move_path) : ''
        return op + ' ' + name + move + '\n' + c.diff
      })
      .join('\n')
    return { kind: 'file', title: '允许本次文件变更？', detail }
  }
  if (method === permission) {
    const access = p.permissions
    const fs = access?.fileSystem
    if (
      !fs ||
      access.network ||
      Object.keys(access).some((k) => !['network', 'fileSystem'].includes(k)) ||
      Object.keys(fs).some((k) => !['read', 'write', 'entries'].includes(k))
    ) {
      return
    }
    const root = resolve(cwd, checkedPath(cwd, p.cwd))
    const lines = new Set<string>()
    const describe = (key: string, path: unknown) => {
      if (!['read', 'write'].includes(key) || typeof path !== 'string' || !path.startsWith(sep)) {
        throw new RunnerError('unsafe')
      }
      lines.add((key === 'read' ? '读取 ' : '写入 ') + checkedPath(cwd, path))
    }
    for (const key of ['read', 'write']) {
      const paths = fs[key] ?? []
      if (!Array.isArray(paths)) {
        return
      }
      for (const path of paths) {
        describe(key, path)
      }
    }
    // 新版本也会用 entries 表示路径。拒绝通配符和系统特殊目录。
    for (const entry of fs.entries ?? []) {
      if (
        entry?.path?.type !== 'path' ||
        Object.keys(entry).some((k) => !['path', 'access'].includes(k)) ||
        Object.keys(entry.path).some((k) => !['type', 'path'].includes(k))
      ) {
        return
      }
      describe(entry.access, entry.path.path)
    }
    if (!lines.size || root !== cwd) {
      return
    }
    return {
      kind: 'permissions',
      title: '允许本轮临时文件权限？',
      detail: [...lines, p.reason].filter(Boolean).join('\n'),
    }
  }
}

// 手机端不能批准被截断、被隐藏或包含方向控制符的命令与变更。
function complete(detail: string) {
  return (
    detail === visible(detail, 8000) &&
    !/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]|https?:\/\/[^/\s]+:[^/\s]+@|(?:--?)(?:password|token|secret|api-key)\s+\S/i.test(
      detail
    )
  )
}

export async function runCodex(
  q: RunInput,
  getNetwork: NetworkProvider = () => codexNetwork(q.home, process.env)
): Promise<void> {
  const { signal, home, cwd } = q
  signal.throwIfAborted()
  if (
    !q.projectId ||
    (q.forkTurnId && (!q.threadId || q.legacy)) ||
    cwd === parsePath(cwd).root ||
    !sameWorkspace(realpathSync.native(cwd), cwd) ||
    !lstatSync(cwd).isDirectory()
  ) {
    throw new RunnerError('unsafe')
  }
  const network = await getNetwork()
  const flags = args(home)
  signal.throwIfAborted()
  try {
    await session(q, flags, network)
  } catch (error) {
    if (!(error instanceof WriterBusy) || !q.threadId || !q.sharedOwner || q.forkTurnId) {
      throw error
    }
    await q.validate()
    signal.throwIfAborted()
    const connection = await openShared(home, signal)
    if (!connection) {
      signal.throwIfAborted()
      throw new RunnerError('thread_busy', 'no_connection')
    }
    try {
      signal.throwIfAborted()
      await session(q, flags, network, connection, error.policy)
    } finally {
      connection.close()
    }
  }
}

function session(
  q: RunInput,
  flags: string[],
  network: NodeJS.ProcessEnv,
  shared?: Shared,
  expected?: Policy
) {
  const { signal, home, cwd } = q
  return new Promise<void>((resolveRun, reject) => {
    const child = shared
      ? undefined
      : spawn(q.binary, flags, {
          cwd,
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true,
          shell: false,
          env:
            process.platform === 'win32'
              ? { ...windowsEnvironment(process.env, home, tmpdir()), ...network }
              : {
                  ...network,
                  CODEX_HOME: home,
                  HOME: homedir(),
                  USER: process.env.USER,
                  LANG: 'en_US.UTF-8',
                  PATH: '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin',
                  TMPDIR: tmpdir(),
                },
        })
    let thread = '',
      turn = '',
      announcedTurn = '',
      buffer = '',
      finished = false,
      starting = false
    let awaiting: number | string | undefined
    let policy: Policy
    const clientId = shared ? randomUUID() : undefined
    let submitted = false
    let acknowledged = ''
    let firstInput = ''
    let steering: { id: string; sent: boolean; done: (error?: Error) => void } | undefined
    const requests = new Set<string>()
    const patches = new Map<string, any[]>()
    const feed = new ExecutionFeed()
    const send = (data: object) => {
      if (finished) {
        return
      }
      if (shared) {
        shared.send(data)
      } else if (child?.stdin.writable) {
        child.stdin.write(JSON.stringify(data) + '\n')
      }
    }
    // 引导是本轮的一次独立请求，校验和答复共用超时。失败时不影响原任务，也不重发。
    const steer = async (text: string, clientId: string) => {
      if (
        !thread ||
        !turn ||
        finished ||
        signal.aborted ||
        awaiting !== undefined ||
        steering ||
        !/^[a-f0-9]{32}$/.test(clientId) ||
        requests.has(clientId) ||
        requests.size >= 128 ||
        !text.trim() ||
        text.includes('\0') ||
        text.length > 4000
      ) {
        throw new RunnerError('conflict')
      }
      const id = 'steer:' + clientId
      requests.add(clientId)
      return new Promise<void>((resolve, reject) => {
        const done = (error?: Error) => {
          if (steering?.id !== id) {
            return
          }
          clearTimeout(deadline)
          steering = undefined
          if (error) {
            reject(error)
            return
          }
          // CLI 会另发 userMessage 通知。以受理回执为准，避免重复展示或混入初始提示词。
          try {
            feed.update({ type: 'userMessage', id, content: [{ type: 'text', text }] }, 'completed')
            q.onMessages?.(feed.messages())
          } catch {
            reject(new RunnerError('unavailable'))
            return
          }
          resolve()
        }
        const deadline = setTimeout(() => done(new RunnerError('timeout')), 10000)
        steering = { id, sent: false, done }
        const submit = async () => {
          await q.validate()
          if (steering?.id !== id) {
            return
          }
          if (finished || signal.aborted || awaiting !== undefined) {
            done(new RunnerError('conflict'))
            return
          }
          if (child && !child.stdin.writable) {
            done(new RunnerError('unavailable'))
            return
          }
          steering.sent = true
          send({
            id,
            method: 'turn/steer',
            params: {
              threadId: thread,
              expectedTurnId: turn,
              clientUserMessageId: clientId,
              input: [{ type: 'text', text, text_elements: [] }],
            },
          })
        }
        void submit().catch((err) =>
          done(err instanceof Error ? err : new RunnerError('unavailable'))
        )
      })
    }
    const finish = (error?: unknown) => {
      if (finished) {
        return
      }
      if (
        error &&
        thread &&
        turn &&
        !(shared && error instanceof RunnerError && error.code === 'delivery_unknown')
      ) {
        send({ id: 99, method: 'turn/interrupt', params: { threadId: thread, turnId: turn } })
      }
      finished = true
      steering?.done(error instanceof RunnerError ? error : new RunnerError('conflict'))
      clearTimeout(timer)
      clearTimeout(startup)
      signal.removeEventListener('abort', abort)
      if (!child) {
        if (error) {
          reject(error)
        } else {
          resolveRun()
        }
        return
      }
      // 等待 app-server 回收，避免上一轮还在运行时释放会话占用。
      const terminate = setTimeout(
        () => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGTERM')
          }
        },
        error ? 600 : 1000
      )
      const kill = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL')
        }
        child.stdout.destroy()
      }, 2500)
      child.once('close', () => {
        clearTimeout(terminate)
        clearTimeout(kill)
        if (error) {
          reject(error)
        } else {
          resolveRun()
        }
      })
      child.stdin.end()
    }
    const abort = () =>
      finish(new RunnerError(shared && submitted && !turn ? 'delivery_unknown' : 'failed'))
    const stopped = () =>
      finish(
        new RunnerError(shared ? (submitted ? 'delivery_unknown' : 'thread_busy') : 'unavailable')
      )
    const timeout = () =>
      finish(new RunnerError(shared && submitted && !turn ? 'delivery_unknown' : 'timeout'))
    const startup = setTimeout(timeout, 45000)
    const timer = setTimeout(timeout, 30 * 60000)
    signal.addEventListener('abort', abort, { once: true })
    child?.once('error', stopped)
    child?.once('exit', stopped)
    child?.stdin.on('error', stopped)
    child?.stdout.on('error', stopped)
    const ask = async (id: number | string, method: string, p: any) => {
      if (![command, file, permission].includes(method)) {
        send({ id, error: { code: -32601, message: '手机端不支持该操作' } })
        finish(new RunnerError('unsupported'))
        return
      }
      const answer = (accepted: boolean) =>
        send({
          id,
          result:
            method === permission
              ? { permissions: accepted ? p.permissions : {}, scope: 'turn' }
              : { decision: accepted ? 'accept' : 'decline' },
        })
      if (
        awaiting !== undefined ||
        !thread ||
        !turn ||
        p?.threadId !== thread ||
        p.turnId !== turn
      ) {
        answer(false)
        return
      }
      let prompt: Review | undefined
      try {
        prompt = review(method, p, cwd, patches)
      } catch {
        prompt = undefined
      }
      if (!prompt || !complete(prompt.detail)) {
        answer(false)
        return
      }
      awaiting = id
      if (steering && !steering.sent) {
        steering.done(new RunnerError('conflict'))
      }
      const accepted = await q.approve(prompt)
      if (shared && awaiting !== id) {
        return
      }
      if (accepted) {
        await q.validate()
      }
      signal.throwIfAborted()
      if (finished || awaiting !== id) {
        return
      }
      awaiting = undefined
      const again = review(method, p, cwd, patches)
      answer(accepted && again?.detail === prompt.detail)
    }
    const confirmTurn = () => {
      if (!acknowledged || turn) {
        return
      }
      // 其他客户端的 turn/start 也会广播；正在执行时 turn/start 还可能变成引导。
      // 只认本次回执、开始通知和首条用户消息三者一致的轮次。
      if (shared && (!announcedTurn || !firstInput)) {
        return
      }
      if (
        (announcedTurn && acknowledged !== announcedTurn) ||
        (firstInput && acknowledged !== firstInput)
      ) {
        finish(new RunnerError(shared ? 'delivery_unknown' : 'conflict'))
        return
      }
      clearTimeout(startup)
      turn = acknowledged
      q.onTurn?.(turn)
      q.onSteer?.(steer)
    }
    const submit = () => {
      if (finished || submitted || signal.aborted) {
        return
      }
      if (q.submitBefore && Date.now() >= q.submitBefore) {
        finish(new RunnerError('timeout'))
        return
      }
      submitted = true
      if (shared) {
        q.onSharedSubmit?.()
      }
      send({
        id: 4,
        method: 'turn/start',
        params: {
          threadId: thread,
          clientUserMessageId: clientId,
          input: [{ type: 'text', text: q.text, text_elements: [] }],
        },
      })
    }
    const resumeParams = {
      threadId: q.threadId,
      excludeTurns: true,
      initialTurnsPage: { limit: 1, sortDirection: 'desc', itemsView: 'summary' },
    }
    const readShared = (id: 7 | 8) =>
      send({ id, method: 'thread/read', params: { threadId: q.threadId, includeTurns: false } })
    const consume = (msg: any) => {
      if (finished) {
        return
      }
      const p = msg.params
      if (msg.method && msg.id !== undefined) {
        // 共享连接可能重放桌面已有的审批或请求调用桌面专有工具。不能代答或拒绝。
        if (
          shared &&
          (!turn ||
            p?.threadId !== thread ||
            p?.turnId !== turn ||
            ![command, file, permission].includes(msg.method) ||
            awaiting !== undefined)
        ) {
          return
        }
        void ask(msg.id, msg.method, p).catch(finish)
        return
      }
      if (!msg.method) {
        const v = msg.result
        if (typeof msg.id === 'string' && msg.id.startsWith('steer:')) {
          if (steering && steering.id === msg.id && steering.sent) {
            if (msg.error?.code === -32601) {
              steering.done(new RunnerError('unsupported'))
            } else if (msg.error || v?.turnId !== turn) {
              steering.done(new RunnerError('conflict'))
            } else {
              steering.done()
            }
          }
          return
        }
        if (msg.id === 5) {
          return
        }
        if (msg.error || !v) {
          if (
            !shared &&
            msg.id === 3 &&
            q.threadId &&
            !q.forkTurnId &&
            !starting &&
            msg.error?.code === -32600 &&
            msg.error.message === 'thread ' + q.threadId + ' already has an active writer'
          ) {
            finish(new WriterBusy(policy))
          } else if (msg.id === 3 && q.forkTurnId) {
            finish(new RunnerError('fork_changed'))
          } else {
            finish(
              new RunnerError(shared ? (submitted ? 'delivery_unknown' : 'thread_busy') : 'failed')
            )
          }
          return
        }
        if (msg.id === 1) {
          send({ method: 'initialized', params: {} })
          if (shared) {
            if (
              !expected ||
              !q.sharedOwner ||
              typeof v.codexHome !== 'string' ||
              realpathSync.native(v.codexHome) !== realpathSync.native(home)
            ) {
              throw new RunnerError('unsafe')
            }
            policy = expected
            send({ id: 6, method: 'account/read', params: { refreshToken: false } })
          } else {
            send({ id: 2, method: 'config/read', params: { cwd } })
          }
        } else if (msg.id === 6 && shared) {
          if (!q.sharedOwner || !sharedOwnerMatches(home, q.sharedOwner, v)) {
            throw new RunnerError('unsafe')
          }
          readShared(7)
        } else if ((msg.id === 7 || msg.id === 8) && shared) {
          const meta = v.thread
          if (meta?.status?.type === 'active') {
            throw new RunnerError('thread_active')
          }
          // 控制套接字可能属于另一份未加载该会话的服务。不能让它从磁盘争抢写锁。
          if (meta?.status?.type !== 'idle') {
            throw new RunnerError(
              'thread_busy',
              meta?.status?.type === 'notLoaded' ? 'not_loaded' : undefined
            )
          }
          if (
            meta.id !== q.threadId ||
            meta.ephemeral !== false ||
            (meta.projectId !== q.projectId && !(q.legacy && meta.projectId === null)) ||
            !sameWorkspace(meta.cwd, cwd) ||
            meta.canAcceptDirectInput === false
          ) {
            throw new RunnerError('unsafe')
          }
          if (msg.id === 7) {
            // 不写入权限、模型、工具或工作区覆盖项，沿用持有者的会话。
            send({ id: 3, method: 'thread/resume', params: resumeParams })
          } else if (thread) {
            submit()
          }
        } else if (msg.id === 2 && !shared) {
          verifyConfig(v.config)
          policy = desktopPolicy(home, v)
          send({
            id: 3,
            method: q.forkTurnId ? 'thread/fork' : q.threadId ? 'thread/resume' : 'thread/start',
            params: {
              cwd,
              runtimeWorkspaceRoots: [cwd],
              ...policy,
              ...(q.forkTurnId
                ? {
                    threadId: q.threadId,
                    lastTurnId: q.forkTurnId,
                    ephemeral: false,
                    deferGoalContinuation: true,
                    excludeTurns: true,
                  }
                : q.threadId
                  ? resumeParams
                  : {
                      projectId: q.projectId,
                      ephemeral: false,
                      dynamicTools: [],
                      selectedCapabilityRoots: [],
                    }),
            },
          })
        } else if (msg.id === 3 && !starting) {
          starting = true
          thread = verifyThread(v, q, policy)
          void q
            .validate()
            .then(async () => {
              if (finished || signal.aborted) {
                return
              }
              q.onThread(thread)
              if (q.forkTurnId) {
                // 新分支在首次发言前就应已入库，先检查归属和授权再执行。
                await q.validate()
              }
              if (!q.threadId || q.forkTurnId) {
                const name = visible(
                  (q.forkTurnId ? '手机分支 · ' : '') + q.text.trim().split(/\r?\n/)[0],
                  48
                )
                send({ id: 5, method: 'thread/name/set', params: { threadId: thread, name } })
              }
              if (shared) {
                readShared(8)
              } else {
                submit()
              }
            })
            .catch(finish)
        } else if (msg.id === 4) {
          const id = v.turn?.id
          if (!submitted || !thread || !id || typeof id !== 'string' || acknowledged) {
            finish(new RunnerError(shared ? 'delivery_unknown' : 'conflict'))
            return
          }
          acknowledged = id
          confirmTurn()
        }
        return
      }
      if (!thread || p?.threadId !== thread) {
        return
      }
      if (msg.method === 'turn/started') {
        if (shared && !submitted) {
          finish(new RunnerError('thread_active'))
          return
        }
        if (!p.turn?.id || (turn && turn !== p.turn.id) || announcedTurn) {
          finish(new RunnerError(shared ? 'delivery_unknown' : 'conflict'))
          return
        }
        announcedTurn = p.turn.id
        confirmTurn()
        return
      }
      if (shared && msg.method === 'item/started' && p.item?.type === 'userMessage') {
        if (!submitted) {
          finish(new RunnerError('thread_active'))
        } else if (!turn && p.item.clientId === clientId && !firstInput && p.turnId) {
          firstInput = p.turnId
          confirmTurn()
        } else if (!turn || p.turnId !== turn || !requests.has(p.item.clientId)) {
          // 另一端在发起或追加输入，放弃控制，不中断、转发或自动补发。
          finish(new RunnerError('delivery_unknown'))
        }
        return
      }
      if (
        msg.method === 'serverRequest/resolved' &&
        awaiting !== undefined &&
        p.requestId === awaiting
      ) {
        if (shared) {
          awaiting = undefined
          q.onApprovalResolved?.()
        } else {
          finish(new RunnerError('conflict'))
        }
        return
      }
      if (shared && submitted && !turn && msg.method === 'turn/completed') {
        finish(new RunnerError('delivery_unknown'))
        return
      }
      if (!turn) {
        return
      }
      if (msg.method === 'turn/completed' && p.turn?.id === turn) {
        if (
          p.turn.status !== 'completed' ||
          awaiting !== undefined ||
          !feed.messages().some((m) => !m.user && !m.activity)
        ) {
          finish(new RunnerError('failed'))
        } else {
          finish()
        }
        return
      }
      if (p.turnId !== turn) {
        return
      }
      const item = p.item
      if (msg.method === 'item/started' && item?.type === 'fileChange') {
        patches.set(item.id, item.changes)
      }
      if (msg.method === 'item/completed') {
        patches.delete(item?.id)
      }
      // 仅发送白名单摘要和完整的可见回复，提示词单独发送。工具参数、标准输出和思考内容留在电脑上。
      if (
        item &&
        item.type !== 'userMessage' &&
        (msg.method === 'item/started' || msg.method === 'item/completed')
      ) {
        feed.update(item, msg.method === 'item/started' ? 'started' : 'completed')
        const rows = feed.messages()
        q.onMessages?.(rows)
        if (item.type === 'agentMessage' && msg.method === 'item/completed') {
          const text = rows.filter((row) => !row.user && !row.activity).map((row) => row.text)
          while (text.length > 1 && text.join('\n\n').length > 24000) {
            text.shift()
          }
          if (text.length) {
            q.onText(visible(text.join('\n\n')))
          }
        }
      }
    }
    shared?.onClose(stopped)
    shared?.onMessage((message) => {
      try {
        consume(message)
      } catch (e) {
        finish(
          e instanceof RunnerError ? e : new RunnerError(submitted ? 'delivery_unknown' : 'unsafe')
        )
      }
    })
    child?.stdout.setEncoding('utf8').on('data', (chunk) => {
      if (finished) {
        return
      }
      buffer += chunk
      if (buffer.length > 16000000) {
        finish(new RunnerError('failed'))
        return
      }
      let index
      while (!finished && (index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        try {
          if (line.trim()) {
            consume(JSON.parse(line))
          }
        } catch (e) {
          finish(e instanceof RunnerError ? e : new RunnerError('failed'))
        }
      }
    })
    send({
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'cowork_mobile', version: '0.19.0' },
        capabilities: { experimentalApi: true },
      },
    })
  })
}
