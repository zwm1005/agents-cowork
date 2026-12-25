import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
} from 'node:fs'
import { sameWindowsFolder } from '../windows-codex'
import { basename, dirname, isAbsolute, join, sep, parse } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { zstdDecompressSync } from 'node:zlib'
import { ExecutionFeed } from '../pwa/execution-feed'
import {
  AccessLost,
  ActiveThread,
  MissingThread,
  type Project,
  type Scope,
  reference,
  visible,
} from './catalog'

const coworkId = /^cowork-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/
const safeId = /^[\w-]{1,160}$/
const MiB = 1024 * 1024
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex')

function canonical(path: string) {
  if (process.platform !== 'win32') {
    return path
  }
  if (!/^[a-z]:[\\/]/i.test(path) || path.slice(2).includes(':')) {
    return ''
  }
  try {
    const actual = realpathSync.native(path)
    if (sameWindowsFolder(actual, path)) {
      return actual
    }
  } catch {}
  return ''
}

function directory(path: string) {
  try {
    if (isAbsolute(path) && realpathSync.native(path) === path) {
      const stat = lstatSync(path, { bigint: true })
      if (stat.isDirectory()) {
        return [String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]
      }
    }
  } catch {}
}

function read(file: string, limit: number) {
  if (!directory(dirname(file))) {
    throw new AccessLost()
  }
  const original = lstatSync(file, { bigint: true })
  if (!original.isFile()) {
    throw new AccessLost()
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd, { bigint: true })
    if (opened.dev !== original.dev || opened.ino !== original.ino) {
      throw new AccessLost()
    }
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || stat.size <= 0) {
      throw new AccessLost()
    }
    const bytes = Buffer.alloc(stat.size)
    if (readSync(fd, bytes) !== stat.size) {
      throw new AccessLost()
    }
    return { bytes, stat }
  } finally {
    closeSync(fd)
  }
}

// 本版桌面配置只有 API 授权，没有可供比对的登录账号。授权与当前凭据文件绑定，
// 切换或更新凭据后原有指纹失效。密钥由 Harness 自身读取，不能传到网页、日志或命令行。
function identity(home: string) {
  try {
    const { bytes, stat } = read(join(home, '.credentials.yaml'), MiB)
    try {
      // Windows 入口在读取前已用 Get-Acl 核验所有者和写入权限。
      const text = bytes.toString('utf8').replace(/\r\n/g, '\n')
      if (
        (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || stat.mode & 0o077)) ||
        !text.includes('\n    kind: grant\n') ||
        !text.includes('\nrefs:\n  DEEPSEEK_API_KEY: ') ||
        !/^  DEEPSEEK_API_KEY: (?!null$|~$)[\w._-]+$/m.test(text)
      ) {
        throw new AccessLost()
      }
      return {
        provider: 'deepseek-official' as const,
        owner: hash(['dsh', home, createHash('sha256').update(bytes).digest('hex')]),
      }
    } finally {
      bytes.fill(0)
    }
  } catch {
    throw new AccessLost('请在 DeepSeek Harness 配置 API 凭据')
  }
}

export function dshProvider(home: string) {
  return identity(home).provider
}

type Event = { type: string; data?: any }
function textBlocks(message: any): string {
  const display = message?.moderation?.display
  if (
    !Array.isArray(message?.content) ||
    message.hidden ||
    message.moderation?.moderated ||
    (display && display.mode !== 'show')
  ) {
    return ''
  }
  return message.content
    .filter(
      (block: any) => block?.type === 'text' && typeof block.text === 'string' && !block.hidden
    )
    .map((block: any) => block.text)
    .join('\n')
}

function toolItem(data: any) {
  const id = data.callId
  let args
  try {
    args = JSON.parse(data.arguments)
  } catch {}
  switch (data.name) {
    case 'bash':
      return { id, type: 'commandExecution', command: args?.command }
    case 'read':
    case 'list_files':
    case 'glob':
    case 'grep':
      return {
        id,
        type: 'commandExecution',
        commandActions: [
          { type: data.name === 'read' ? 'read' : data.name === 'grep' ? 'search' : 'listFiles' },
        ],
      }
    case 'edit':
    case 'write':
      return { id, type: 'fileChange', changes: [{ path: args?.file_path }] }
    case 'read_image':
      return { id, type: 'imageView' }
    case 'web_search':
    case 'web_fetch':
      return { id, type: 'webSearch' }
    case 'subagent':
      return { id, type: 'collabAgentToolCall' }
    default:
      return { id, type: 'dynamicToolCall' }
  }
}

// 同一条白名单路径处理 SDK 事件与历史。尤其不能把包装成 user/message 的系统上下文、
// 工具结果、摘要、技能和子任务消息当作用户输入，也不回传 stream 中的推理和重放数据。
export class DshFeed {
  private feed = new ExecutionFeed()
  private calls = new Map<string, ReturnType<typeof toolItem>>()
  private approvals = new Map<string, string>()

  update({ type, data }: Event) {
    if (type === 'user/message' && data?.role === 'user' && data.source?.kind === 'user') {
      this.feed.update(
        { type: 'userMessage', id: data.id, content: [{ type: 'text', text: textBlocks(data) }] },
        'completed'
      )
    } else if (type === 'assistant/message') {
      const m = data?.message
      if (m?.role === 'assistant' && m.source?.kind === 'model') {
        this.feed.update(
          { type: 'agentMessage', id: m.id, text: textBlocks(m), moderation: m.moderation },
          'completed'
        )
      }
    } else if (type === 'tool/call' && typeof data?.callId === 'string' && this.calls.size < 100) {
      const item = toolItem(data)
      this.calls.set(data.callId, item)
      this.feed.update(item, 'started')
    } else if (
      type === 'approval/asked' &&
      typeof data?.id === 'string' &&
      this.calls.has(data.callId) &&
      this.approvals.size < 100
    ) {
      this.approvals.set(data.id, data.callId)
    } else if (type === 'approval/decided') {
      const id = this.approvals.get(data?.id)
      this.approvals.delete(data?.id)
      if (id && data.outcome === 'rejected') {
        this.finish(id, 'declined')
      }
    } else if (type === 'tool/result' && data?.message?.role === 'tool') {
      const msg = data.message
      this.finish(msg.toolCallId, msg.isError ? 'failed' : 'completed')
    }
  }

  private finish(id: string, status: 'declined' | 'failed' | 'completed') {
    const item = this.calls.get(id)
    if (item) {
      this.feed.update({ ...item, status }, 'completed')
      this.calls.delete(id)
    }
  }

  messages() {
    return this.feed.messages()
  }
}

type Workspace = { path: string; title: string; sessionIds: string[] }
type Registry = {
  owner: string
  projects: Project[]
  unavailable: string[]
  assigned: Map<string, string>
  archived: Set<string>
}

function registry(home: string, scope?: Scope): Registry {
  const { owner } = identity(home)
  if (scope && scope.owner !== owner) {
    throw new AccessLost()
  }
  const projects: Project[] = []
  const unavailable: string[] = []
  const assigned = new Map<string, string>()
  try {
    const { bytes } = read(join(home, 'storages', 'workspace.json'), 8 * MiB)
    const { unit, global, tables } = JSON.parse(bytes.toString('utf8'))
    if (
      unit?.name !== 'workspace' ||
      unit.version !== 2 ||
      !Array.isArray(global?.workspaceIds) ||
      !Array.isArray(global?.archivedSessionIds) ||
      !tables?.workspaces
    ) {
      throw new AccessLost()
    }
    const archived = new Set<string>(global.archivedSessionIds)
    const roots = new Set<string>()
    for (const key of global.workspaceIds) {
      const ws: Workspace = tables.workspaces[key]
      if (
        typeof key !== 'string' ||
        !safeId.test(key) ||
        !Array.isArray(ws?.sessionIds) ||
        typeof ws.path !== 'string'
      ) {
        throw new AccessLost()
      }
      const id = 'dsh:' + key
      for (const session of ws.sessionIds) {
        if (typeof session !== 'string' || !safeId.test(session) || assigned.has(session)) {
          throw new AccessLost()
        }
        assigned.set(session, id)
      }
      const path = canonical(ws.path)
      const root = directory(path)
      const name = visible(
        (typeof ws.title === 'string' && ws.title.trim()) || basename(ws.path),
        160
      )
      if (!root || path === parse(path).root) {
        unavailable.push(name)
        continue
      }
      if (roots.has(path)) {
        throw new AccessLost()
      }
      roots.add(path)
      const fingerprint = hash(['dsh', owner, id, path, root])
      if (!scope || scope.projects.includes(fingerprint)) {
        projects.push({ id, provider: 'dsh', name, roots: [path], fingerprint })
      }
    }
    if (scope && (!projects.length || projects.length !== scope.projects.length)) {
      throw new AccessLost()
    }
    return { owner, projects, unavailable, assigned, archived }
  } catch {
    throw new AccessLost()
  }
}

// Desktop 的 Workspace 记录关联会话，SDK 没有写入此清单。只补收 CoWork 创建的
// UUID 会话，之后仍须验证实际头部和 cwd。绝不信任目录名推导出的路径。
function files(home: string, index: Registry) {
  const root = join(home, 'sessions')
  const found = new Map<string, string>()
  if (!directory(root)) {
    return found
  }
  const allowed = new Set(index.projects.map((p) => p.id))
  const duplicate = new Set<string>()
  for (const bucket of readdirSync(root, { withFileTypes: true })) {
    if (!bucket.isDirectory()) {
      continue
    }
    const folder = join(root, bucket.name)
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const id = entry.name
      const assigned = index.assigned.get(id)
      if (
        !entry.isDirectory() ||
        index.archived.has(id) ||
        !(assigned ? allowed.has(assigned) : coworkId.test(id))
      ) {
        continue
      }
      if (found.has(id)) {
        duplicate.add(id)
      }
      found.set(id, join(folder, id, 'session.v4.jsonl.zstd'))
    }
  }
  for (const id of duplicate) {
    found.delete(id)
  }
  return found
}

// Harness 用多个独立 zstd 帧追加 JSONL。Node 原生解压一次仅返回一个帧。
// 逐帧计量输入与输出，禁止把未知格式、重复头、半条记录当作合法的会话。
function* events(bytes: Buffer) {
  let left = 96 * MiB
  let frames = 0
  for (let offset = 0; offset < bytes.length;) {
    if (++frames > 20000 || left <= 0) {
      throw new MissingThread()
    }
    const decoded = zstdDecompressSync(bytes.subarray(offset), {
      info: true,
      maxOutputLength: Math.min(24 * MiB, left),
    }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } }
    const n = decoded.engine.bytesWritten
    if (!Number.isSafeInteger(n) || n <= 0 || offset + n > bytes.length) {
      throw new MissingThread()
    }
    left -= decoded.buffer.length
    offset += n
    for (const line of decoded.buffer.toString('utf8').split('\n')) {
      if (line) {
        yield JSON.parse(line)
      }
    }
  }
}

type Session = {
  id: string
  project: Project
  file: string
  updated: number
  title: string
  active: boolean
  safe: boolean
  pending: boolean
}

type Turn = { id: string; messages: ReturnType<DshFeed['messages']> }
function inspect(
  file: string,
  id: string,
  index: Registry,
  history?: { secret: string; before?: string }
) {
  const { bytes } = read(file, 24 * MiB)
  const rows = events(bytes)
  const header = rows.next().value
  const owner = index.assigned.get(id)
  const cwd = typeof header?.cwd === 'string' ? canonical(header.cwd) : ''
  const project = index.projects.find((p) => p.roots[0] === cwd)
  if (
    !project ||
    (owner ? owner !== project.id : !coworkId.test(id)) ||
    index.archived.has(id) ||
    header.type !== 'session' ||
    header.version !== 4 ||
    header.id !== id ||
    !Number.isSafeInteger(header.createdAt) ||
    header.delegationDepth !== 0 ||
    header.isSeeded !== false ||
    header.parentSession
  ) {
    throw new MissingThread()
  }
  let title = ''
  let updated = header.createdAt
  let active = false
  let unsafeCwd = false
  let sandbox, preset, approval
  const turns: Turn[] = []
  let feed: DshFeed | undefined
  let turnId = ''
  let reached = false
  let more = false
  const finish = () => {
    if (feed) {
      if (turns.length === 5) {
        turns.shift()
        more = true
      }
      turns.push({ id: turnId, messages: feed.messages() })
      feed = undefined
    }
  }
  for (const event of rows) {
    const { type, data, time } = event
    if (type === 'session' || type === 'subagent/descriptor') {
      throw new MissingThread()
    }
    if (Number.isSafeInteger(time)) {
      updated = Math.max(time, updated)
    }
    switch (type) {
      case 'permission/preset':
        preset = data?.preset
        break
      case 'sandbox/mode':
        sandbox = data?.mode
        break
      case 'approval/policy':
        approval = data?.policy
        break
      case 'session/title':
        if (typeof data?.title === 'string' && data.title.trim()) {
          title = visible(data.title.trim(), 160)
        }
        break
      case 'user/message':
        if (!title && data?.role === 'user' && data.source?.kind === 'user') {
          title = visible(textBlocks(data).trim(), 160)
        }
        break
      case 'turn/start':
        finish()
        active = true
        if (history && !reached && Number.isSafeInteger(data?.turn)) {
          turnId = reference(history.secret, id, String(data.turn))
          reached = turnId === history.before
          if (!reached) {
            feed = new DshFeed()
          }
        }
        break
      case 'turn/end':
        active = false
        finish()
        break
      default:
        if (/working[-/]directory|\/cwd/.test(type)) {
          unsafeCwd = true
        }
    }
    feed?.update(event)
  }
  finish()
  if (history?.before && !reached) {
    throw new MissingThread()
  }
  const modes = new Set(['read-only', 'workspace-write'])
  const safe = !unsafeCwd && modes.has(preset) && modes.has(sandbox) && approval === 'ask'
  const row: Session = {
    id,
    project,
    file,
    updated: Math.floor(updated / 1000),
    title: title || '未命名会话',
    active,
    safe,
    pending: preset === undefined || sandbox === undefined || approval === undefined,
  }
  return { row, turns, next: more ? turns[0].id : null }
}

// session.lock 在释放后也会保留。先检查本机文件占用，最终互斥仍由 SDK resume 申请写锁。
// 不读取进程参数，不调用 shell，也不通过申请锁来改变另一个进程的状态。
async function occupied(file: string) {
  const lock = join(dirname(file), 'session.lock')
  const status = lstatSync(lock, { throwIfNoEntry: false })
  if (!status) {
    return false
  }
  if (process.platform === 'win32' || !status.isFile() || status.nlink !== 1) {
    return true
  }
  return new Promise<boolean>((resolve) => {
    execFile(
      '/usr/sbin/lsof',
      ['-nP', '-Fp', lock],
      { timeout: 3000, maxBuffer: 8192 },
      (error, stdout, stderr) => {
        resolve(error?.code !== 1 || !!stdout || !!stderr)
      }
    )
  })
}

function target(index: Registry, secret: string, project: string, thread?: string) {
  const p = index.projects.find((p) => reference(secret, p.id) === project)
  if (!p) {
    throw new AccessLost()
  }
  const cwd = p.roots[0]
  return { cwd, projectId: p.id, threadId: thread, legacy: false }
}

export class DshCatalog {
  constructor(private home: string) {}

  accountOwner() {
    return identity(this.home).owner
  }

  async list(scope?: Scope) {
    const { owner, projects, unavailable } = registry(this.home, scope)
    return { owner, projects, unavailable, label: 'DeepSeek Harness', local: undefined }
  }

  async snapshot(scope: Scope, secret: string) {
    const index = registry(this.home, scope)
    const projects = index.projects.map((p) => ({
      id: reference(secret, p.id),
      name: p.name,
      directoryHint: visible(p.roots[0].split(sep).slice(-2).join('/'), 160),
    }))
    const threads = []
    const found = files(this.home, index)
    const expected = new Set(index.projects.map((p) => p.id))
    let partial = [...index.assigned].some(
      ([id, p]) => expected.has(p) && !index.archived.has(id) && !found.has(id)
    )
    for (const [id, file] of found) {
      try {
        const { row } = inspect(file, id, index)
        threads.push({
          id: reference(secret, row.project.id, id),
          project: reference(secret, row.project.id),
          title: row.title,
          branch: '本地目录',
          updated: row.updated,
        })
      } catch {
        if (index.assigned.has(id)) {
          partial = true
        }
      }
    }
    const current = registry(this.home, scope)
    for (const id of found.keys()) {
      if (current.archived.has(id) || current.assigned.get(id) !== index.assigned.get(id)) {
        throw new MissingThread()
      }
    }
    threads.sort((a, b) => b.updated - a.updated)
    return { projects, threads, partial }
  }

  private find(
    index: Registry,
    secret: string,
    project: string,
    thread: string,
    page?: { secret: string; before?: string }
  ) {
    const { projectId } = target(index, secret, project)
    for (const [id, file] of files(this.home, index)) {
      if (reference(secret, projectId, id) !== thread) {
        continue
      }
      try {
        const result = inspect(file, id, index, page)
        if (result.row.project.id === projectId) {
          return result
        }
      } catch {
        throw new MissingThread()
      }
    }
    throw new MissingThread()
  }

  async history(scope: Scope, secret: string, project: string, thread: string, cursor?: string) {
    const index = registry(this.home, scope)
    const { row, turns, next } = this.find(index, secret, project, thread, {
      secret,
      before: cursor,
    })
    const current = registry(this.home, scope)
    if (
      current.archived.has(row.id) ||
      current.assigned.get(row.id) !== index.assigned.get(row.id) ||
      files(this.home, current).get(row.id) !== row.file
    ) {
      throw new MissingThread()
    }
    return { turns, next }
  }

  async executionTarget(scope: Scope, secret: string, project: string, thread?: string) {
    const index = registry(this.home, scope)
    if (!thread) {
      return target(index, secret, project)
    }
    const { row } = this.find(index, secret, project, thread)
    if (row.active || (await occupied(row.file))) {
      throw new ActiveThread()
    }
    await this.validateTarget(scope, row.project.id, row.project.roots[0], row.id)
    return target(index, secret, project, row.id)
  }

  async validateTarget(
    scope: Scope,
    projectId: string,
    cwd: string,
    threadId?: string,
    firstIndex?: AbortSignal
  ) {
    const until = Date.now() + 5000
    for (;;) {
      firstIndex?.throwIfAborted()
      const index = registry(this.home, scope)
      if (!index.projects.some((p) => p.id === projectId && p.roots[0] === cwd)) {
        throw new AccessLost()
      }
      if (!threadId) {
        return
      }
      const assigned = index.assigned.get(threadId)
      if (
        index.archived.has(threadId) ||
        (assigned ? assigned !== projectId : !coworkId.test(threadId))
      ) {
        throw new MissingThread()
      }
      const file = files(this.home, index).get(threadId)
      const creating = firstIndex && coworkId.test(threadId) && Date.now() < until
      if (file) {
        let row: Session | undefined
        try {
          row = inspect(file, threadId, index).row
        } catch {
          if (!creating) {
            throw new MissingThread()
          }
        }
        if (row && row.project.id !== projectId) {
          throw new MissingThread()
        }
        if (row?.safe) {
          return
        }
        if (row && (!creating || !row.pending)) {
          throw Object.assign(new Error('请在本机核对本轮权限'), { code: 'unsafe' })
        }
      }
      if (!creating) {
        throw new MissingThread()
      }
      // SDK 可能先建立目录、写入头部，再刷新权限事件。仅新建允许短暂等待。
      await delay(100, undefined, { signal: firstIndex })
    }
  }
}
