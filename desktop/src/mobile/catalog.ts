import { tmpdir } from 'node:os'
import { codexNetwork, withoutProxy, type NetworkProvider } from '../codex-network'
import { windowsEnvironment, windowsWorkspacePath, sameWindowsFolder } from '../windows-codex'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { createInterface } from 'node:readline'
import { createHash, createHmac } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'
import { messages, visible } from '../pwa/visible'
export { messages, visible } from '../pwa/visible'

type ReadMethod =
  | 'initialize'
  | 'account/read'
  | 'project/list'
  | 'thread/list'
  | 'thread/read'
  | 'thread/turns/list'
type Call = (method: ReadMethod, params: Record<string, unknown>) => Promise<any>
export class AccessLost extends Error {}
export class MissingThread extends Error {}
export class ActiveThread extends Error {}
export type Project = {
  provider?: 'codex' | 'dsh'
  id: string
  name: string
  roots: string[]
  fingerprint: string
}
export type Scope = { owner: string; projects: string[] }
type Thread = {
  id: string
  name: string | null
  cwd: string
  projectId: string | null
  ephemeral: boolean
  updatedAt: number
  gitInfo?: { branch?: string }
}

// Dedicated stdio connection. The phone cannot choose an RPC method, path or thread ID.
export async function connectCodex(
  binary: string,
  home: string,
  getNetwork: NetworkProvider = () => codexNetwork(home, process.env)
) {
  const network = await getNetwork()
  const child = spawn(binary, ['app-server', '--stdio'], {
    cwd: home,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
    shell: false,
    env:
      process.platform === 'win32'
        ? {
            ...windowsEnvironment(process.env, home, tmpdir()),
            ...network,
          }
        : { ...withoutProxy(process.env), ...network, CODEX_HOME: home },
  })
  let serial = 0
  let closed = false
  const pending = new Map<number, (value?: any) => void>()
  const close = () => {
    if (closed) {
      return
    }
    closed = true
    child.stdin.destroy()
    child.kill()
    for (const finish of pending.values()) {
      finish()
    }
  }
  child.once('error', close)
  child.once('exit', close)
  child.stdin.on('error', close)
  child.stdout.on('error', close)
  const write = (data: object) => child.stdin.write(JSON.stringify(data) + '\n')
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const message = JSON.parse(line)
      if (message.method) {
        if (message.id !== undefined) {
          write({ id: message.id, error: { code: -32601, message: 'read only' } })
        }
        return
      }
      pending.get(message.id)?.(message.result)
    } catch {
      close()
    }
  })
  const call: Call = (method, params) =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(Error('请重新连接 Codex'))
        return
      }
      const id = ++serial
      const timer = setTimeout(close, 30000)
      pending.set(id, (result) => {
        clearTimeout(timer)
        pending.delete(id)
        if (result === undefined) {
          reject(Error('Codex 读取失败，请检查版本或重新连接'))
        } else {
          resolve(result)
        }
      })
      write({ method, id, params })
    })
  try {
    await call('initialize', {
      clientInfo: { name: 'cowork_mobile', version: '0.16.0' },
      capabilities: { experimentalApi: true },
    })
    write({ method: 'initialized', params: {} })
    return {
      catalog: new Catalog(home, call),
      close,
      get closed() {
        return closed
      },
    }
  } catch (error) {
    close()
    throw error
  }
}

function localSettings(home: string) {
  const file = join(home, '.codex-global-state.sqlite')
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    return
  }
  const db = new DatabaseSync(file, { readOnly: true, timeout: 400 })
  try {
    db.exec('BEGIN')
    const query = db.prepare("SELECT value FROM settings WHERE scope = 'global' AND key = ?")
    const read = (key: string) => {
      const field = query.get(key)?.value
      return typeof field === 'string' ? JSON.parse(field) : undefined
    }
    const owner = read('electron-renderer-content-owner')
    const mappings = read('app-server-project-id-by-legacy-project-id-by-host')?.['local:' + home]
    const assignments = read('thread-project-assignments')
    const removed = read('projectless-thread-ids')
    const hosts = read('thread-project-membership-host-ids')
    if (!owner || typeof owner !== 'string') {
      throw new AccessLost()
    }
    const complete = !!mappings && !!assignments && Array.isArray(removed) && !!hosts
    const excluded = new Set<string>(removed ?? [])
    const projectByThread = new Map<string, string>()
    for (const [id, assignment] of Object.entries<any>(assignments ?? {})) {
      const local = assignment?.projectKind === 'local' && (!hosts?.[id] || hosts[id] === 'local')
      const project = local && mappings?.[assignment.projectId]
      if (project && !excluded.has(id)) {
        projectByThread.set(id, project)
      } else {
        excluded.add(id)
      }
    }
    for (const [id, host] of Object.entries(hosts ?? {})) {
      if (host !== 'local') {
        excluded.add(id)
      }
    }
    return { owner, complete, excluded, projectByThread }
  } finally {
    db.close()
  }
}

type Local = ReturnType<typeof localSettings>
export function sameWorkspace(actual: unknown, expected: string) {
  return process.platform === 'win32'
    ? sameWindowsFolder(windowsWorkspacePath(actual), expected)
    : actual === expected
}

function directory(path: string) {
  try {
    if (
      isAbsolute(path) &&
      statSync(path).isDirectory() &&
      sameWorkspace(realpathSync.native(path), path)
    ) {
      return path
    }
  } catch {}
}
function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}
export function reference(secret: string, ...fields: string[]) {
  return createHmac('sha256', secret).update(JSON.stringify(fields)).digest('hex')
}

function identityOf({ account, userId, workspaceRouting }: any, local: Local) {
  if (account?.type !== 'chatgpt' || !userId || !workspaceRouting?.chatgptAccountId) {
    throw new AccessLost('请在 Codex 登录可识别的 ChatGPT 账号')
  }
  return {
    owner: hash([
      userId,
      workspaceRouting.chatgptAccountId,
      workspaceRouting.backendOrigin,
      local?.owner,
    ]),
    label: [account.email, account.workspaceName].filter(Boolean).join(' · ') || '当前 Codex 账号',
  }
}

// 另一个 app-server 即使使用同一 CODEX_HOME，也可能仍登录着切换前的账号。
export function sharedOwnerMatches(home: string, owner: string, account: unknown) {
  return identityOf(account, localSettings(home)).owner === owner
}

export class Catalog {
  constructor(
    private home: string,
    private call: Call,
    private settings = localSettings
  ) {}

  private async all(method: 'project/list' | 'thread/list', params: Record<string, unknown>) {
    const rows: any[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
      const page = await this.call(method, { ...params, limit: 100, cursor })
      rows.push(...page.data)
      cursor = page.nextCursor
      if (cursor) {
        if (seen.has(cursor) || seen.size >= 500) {
          throw Error('工作区索引分页异常')
        }
        seen.add(cursor)
      }
    } while (cursor)
    return rows
  }

  private async identity(local: Local) {
    return identityOf(await this.call('account/read', { refreshToken: false }), local)
  }

  async list(scope?: Scope) {
    const local = this.settings(this.home)
    const identity = await this.identity(local)
    if (scope && scope.owner !== identity.owner) {
      throw new AccessLost()
    }
    const all: Project[] = []
    const unavailable: string[] = []
    const unreadable: string[] = []
    for (const p of await this.all('project/list', {})) {
      const roots: string[] = p.roots.map((r: any) =>
        process.platform === 'win32' ? windowsWorkspacePath(r.path) : r.path
      )
      if (!roots.length || !roots.every(directory)) {
        unavailable.push(p.name)
        unreadable.push(hash([p.id, roots]))
        continue
      }
      all.push({ id: p.id, name: p.name, roots, fingerprint: hash([p.id, roots]) })
    }
    const projects = scope ? all.filter((p) => scope.projects.includes(p.fingerprint)) : all
    if (scope && (projects.length !== scope.projects.length || !projects.length)) {
      throw new AccessLost()
    }
    if ((await this.identity(this.settings(this.home))).owner !== identity.owner) {
      throw new AccessLost()
    }
    return { ...identity, projects, local, unavailable, unreadable }
  }

  private allowed(t: Thread, p: Project, local: Local) {
    if (
      t.ephemeral ||
      !p.roots.some((root) => sameWorkspace(t.cwd, root)) ||
      local?.excluded.has(t.id)
    ) {
      return false
    }
    const old = local?.projectByThread.get(t.id)
    if (old && old !== p.id) {
      return false
    }
    return t.projectId === p.id || (t.projectId === null && old === p.id)
  }

  private async threads(p: Project, local: Local) {
    const params = {
      archived: false,
      currentAccountOnly: true,
      useStateDbOnly: true,
      sortKey: 'updated_at',
    }
    const rows: Thread[] = await this.all('thread/list', { ...params, projectId: p.id })
    const ids = Array.from(local?.projectByThread ?? [])
      .filter(([, project]) => project === p.id)
      .map(([id]) => id)
    for (let start = 0; start < ids.length; start += 100) {
      rows.push(
        ...(await this.all('thread/list', {
          ...params,
          includedThreadIds: ids.slice(start, start + 100),
        }))
      )
    }
    const unique = new Map<string, Thread>()
    for (const t of rows) {
      if (this.allowed(t, p, local)) {
        unique.set(t.id, { ...t, cwd: p.roots.find((root) => sameWorkspace(t.cwd, root))! })
      }
    }
    return [...unique.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async snapshot(scope: Scope, secret: string) {
    const { projects, local } = await this.list(scope)
    const output = []
    const threads = []
    const checked: Array<[Project, Thread]> = []
    for (const p of projects) {
      const id = reference(secret, p.id)
      const hint = p.roots.map((r) => r.split(sep).slice(-2).join('/')).join(' · ')
      output.push({ id, name: p.name, directoryHint: hint })
      for (const t of await this.threads(p, local)) {
        checked.push([p, t])
        threads.push({
          id: reference(secret, p.id, t.id),
          project: id,
          title: visible(t.name?.trim() || '未命名会话', 160),
          branch: visible(t.gitInfo?.branch || '本地目录', 100),
          updated: t.updatedAt,
        })
      }
    }
    const current = await this.list(scope)
    if (checked.some(([p, t]) => !this.allowed(t, p, current.local))) {
      throw new MissingThread()
    }
    return { projects: output, threads, partial: !local?.complete }
  }

  // 只允许从当前账号未归档的项目里反查真实路径和会话，手机不能提供路径或原始 ID。
  async executionTarget(
    scope: Scope,
    secret: string,
    project: string,
    thread?: string
  ): Promise<{
    cwd: string
    projectId: string
    threadId?: string
    legacy: boolean
    completedTurn?: string
  }> {
    const { projects, local } = await this.list(scope)
    const p = projects.find((candidate) => reference(secret, candidate.id) === project)
    if (!p) {
      throw new AccessLost()
    }
    if (!thread) {
      return { cwd: p.roots[0], projectId: p.id, threadId: undefined, legacy: false }
    }
    const row = (await this.threads(p, local)).find((t) => reference(secret, p.id, t.id) === thread)
    if (!row) {
      throw new MissingThread()
    }
    const { thread: meta } = await this.call('thread/read', {
      threadId: row.id,
      includeTurns: false,
    })
    if (meta.id !== row.id || !sameWorkspace(meta.cwd, row.cwd) || !this.allowed(meta, p, local)) {
      throw new MissingThread()
    }
    const page = await this.call('thread/turns/list', {
      threadId: row.id,
      limit: 1,
      sortDirection: 'desc',
      itemsView: 'full',
    })
    if (meta.status?.type === 'active' || page.data[0]?.status === 'inProgress') {
      throw new ActiveThread()
    }
    const latest = page.data[0]
    return {
      cwd: row.cwd,
      projectId: p.id,
      threadId: row.id,
      legacy: meta.projectId === null,
      completedTurn:
        latest?.status === 'completed' && typeof latest.id === 'string' ? latest.id : undefined,
    }
  }

  // 仅本次 thread/start 产生的新 ID 允许等待首次入库。续聊和已验证的会话仍然严格校验。
  async validateTarget(
    scope: Scope,
    projectId: string,
    cwd: string,
    threadId?: string,
    firstIndex?: AbortSignal
  ) {
    const until = Date.now() + 15000
    let interval = 150
    for (;;) {
      firstIndex?.throwIfAborted()
      const { projects, local } = await this.list(scope)
      const project = projects.find((p) => p.id === projectId)
      if (!project?.roots.some((root) => sameWorkspace(cwd, root))) {
        throw new AccessLost()
      }
      if (!threadId) {
        return
      }
      const old = local?.projectByThread.get(threadId)
      if (local?.excluded.has(threadId) || (old && old !== projectId)) {
        throw new MissingThread()
      }
      const params = { currentAccountOnly: true, includedThreadIds: [threadId], limit: 1 }
      const { data } = await this.call('thread/list', { ...params, archived: false })
      if (
        data.some(
          (t: Thread) =>
            t.id === threadId && sameWorkspace(t.cwd, cwd) && this.allowed(t, project, local)
        )
      ) {
        return
      }
      if (data.length || !firstIndex || Date.now() >= until) {
        throw new MissingThread()
      }
      // 空结果还可能代表已归档。这时不等待，不把被移走的任务当作新会话。
      const archived = await this.call('thread/list', { ...params, archived: true })
      if (archived.data.length) {
        throw new MissingThread()
      }
      await delay(Math.min(interval, Math.max(0, until - Date.now())), undefined, {
        signal: firstIndex,
      })
      interval = Math.min(interval * 2, 800)
    }
  }

  async history(
    scope: Scope,
    secret: string,
    project: string,
    thread: string,
    cursor?: string,
    format = messages
  ) {
    const { projects, local } = await this.list(scope)
    const p = projects.find((p) => reference(secret, p.id) === project)
    if (!p) {
      throw new MissingThread()
    }
    const row = (await this.threads(p, local)).find((t) => reference(secret, p.id, t.id) === thread)
    if (!row) {
      throw new MissingThread()
    }
    const { thread: meta } = await this.call('thread/read', {
      threadId: row.id,
      includeTurns: false,
    })
    if (meta.id !== row.id || !sameWorkspace(meta.cwd, row.cwd) || !this.allowed(meta, p, local)) {
      throw new MissingThread()
    }
    const page = await this.call('thread/turns/list', {
      threadId: row.id,
      limit: 5,
      sortDirection: 'desc',
      itemsView: 'full',
      cursor,
    })
    const turns = page.data
      .map((turn: any) => ({
        id: reference(secret, row.id, turn.id),
        messages: format(turn.items),
      }))
      .reverse()
    const { data } = await this.call('thread/list', {
      currentAccountOnly: true,
      archived: false,
      includedThreadIds: [row.id],
      limit: 1,
    })
    const current = await this.list(scope)
    if (
      !data.some(
        (t: Thread) =>
          t.id === row.id && sameWorkspace(t.cwd, row.cwd) && this.allowed(t, p, current.local)
      ) ||
      !directory(row.cwd)
    ) {
      throw new MissingThread()
    }
    return { turns, next: page.nextCursor as string | null }
  }
}
