import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import { join, dirname, win32 } from 'node:path'
import {
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  lstatSync,
  unlinkSync,
  mkdirSync,
  mkdtempSync,
  rmdirSync,
} from 'node:fs'
import { parse, stringify, type TomlTable } from 'smol-toml'
import { z } from 'zod'
import {
  query,
  response,
  type Query,
  type Reply,
  type Registration,
  type DispatchEvent,
} from './dispatch'
import { taskID } from './protocol'

const begin = '# >>> Tandem Desk / tandem_dispatch >>>'
const end = '# <<< Tandem Desk / tandem_dispatch <<<'
const key = () => randomBytes(16).toString('hex')
const unavailable = { error: '派单服务不可用或状态未知，请先核对应用中的任务记录。' }
function atomic(file: string, body: string) {
  const tmp = file + '.' + key()
  writeFileSync(tmp, body, { flag: 'wx', mode: 0o600 })
  try {
    renameSync(tmp, file)
  } catch (e) {
    unlinkSync(tmp)
    throw e
  }
}
function load(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) {
    return ''
  }
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) {
    throw Error('配置文件类型不支持')
  }
  return readFileSync(file, 'utf8')
}
export class DispatchHost {
  assist?: (payload: unknown, signal: AbortSignal) => Promise<unknown>
  private server?: Server
  private socketDir?: string
  private block: string
  private legacy: string[]
  private previousInstall: (path: string) => string[]
  private lastActive = 0
  get heartbeat() {
    return this.lastActive || undefined
  }
  mcpState() {
    if (!this.server?.listening) {
      return 'off'
    }
    return Date.now() - this.lastActive < 21000 ? 'connected' : 'enabled'
  }
  private busy = false
  private pending = new Map<string, (r: Reply) => void>()
  constructor(
    private file: string,
    private endpoint: string,
    executable: string,
    script: string,
    private send: (event: DispatchEvent) => void
  ) {
    const server = {
      command: executable,
      args: [script, endpoint],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      enabled_tools: ['tandem_status', 'tandem_assign', 'tandem_task'],
      tools: { tandem_assign: { approval_mode: 'prompt' } },
    }
    const format = (config: object) =>
      '\n' + begin + '\n' + stringify({ mcp_servers: { tandem_dispatch: config } }) + end + '\n'
    const spec = {
      ...server,
      enabled_tools: [...server.enabled_tools, 'tandem_inbox', 'tandem_accept', 'tandem_complete'],
      tools: {
        ...server.tools,
        tandem_accept: { approval_mode: 'prompt' },
        tandem_complete: { approval_mode: 'approve' },
      },
    }
    const group = { ...spec, enabled_tools: [...spec.enabled_tools, 'tandem_members'] }
    this.legacy = [format(server), format(spec), format(group)]
    const previous = {
      ...group,
      enabled_tools: [...group.enabled_tools, 'tandem_classify'],
      tools: { ...group.tools, tandem_classify: { approval_mode: 'approve' } },
    }
    this.legacy.push(format(previous))
    const current = {
      ...previous,
      enabled_tools: [...previous.enabled_tools, 'tandem_progress'],
      tools: { ...previous.tools, tandem_progress: { approval_mode: 'approve' } },
    }
    this.legacy.push(format(current))
    const rename = (key: string) => key.replace(/^tandem_/, 'cowork_')
    const modern = {
      ...current,
      enabled_tools: [
        ...current.enabled_tools.map(rename),
        'cowork_agents',
        'cowork_delegate',
        'cowork_delegation',
      ],
      tools: {
        ...Object.fromEntries(Object.entries(current.tools).map(([k, v]) => [rename(k), v])),
        cowork_delegate: { approval_mode: 'prompt' },
      },
    }
    this.block = format(modern).replaceAll('mcp_servers.tandem_dispatch', 'mcp_servers.cowork')
    // 迁移应用目录时，必须是同一个本机端点及未修改过的完整配置块。
    this.previousInstall = (command) => {
      const windowsApp = (path: string) =>
        /^[a-z]:\\/i.test(path) &&
        ['Tandem Desk.exe', 'Agents CoWork.exe'].includes(win32.basename(path))
      if (windowsApp(executable) && windowsApp(command)) {
        const resource = win32.join(win32.dirname(command), 'resources', 'dispatch-mcp.cjs')
        return [server, spec, group, previous, current, modern].map((config) =>
          format({ ...config, command, args: [resource, endpoint] }).replaceAll(
            'mcp_servers.tandem_dispatch',
            config === modern ? 'mcp_servers.cowork' : 'mcp_servers.tandem_dispatch'
          )
        )
      }
      const macApp = (path: string) =>
        path.startsWith('/') &&
        ['Tandem Desk', 'Agents CoWork'].some((name) =>
          path.endsWith('.app/Contents/MacOS/' + name)
        )
      if (!macApp(executable) || !macApp(command)) {
        return []
      }
      const resource = join(dirname(dirname(command)), 'Resources/dispatch-mcp.cjs')
      return [previous, current, modern].map((config) =>
        format({ ...config, command, args: [resource, endpoint] }).replaceAll(
          'mcp_servers.tandem_dispatch',
          config === modern ? 'mcp_servers.cowork' : 'mcp_servers.tandem_dispatch'
        )
      )
    }
  }
  // Codex 写回 TOML 时，末尾注释可能丢失或移到插件市场表之后。
  // 仅在协作配置逐字匹配、边界唯一时在内存中复原，不改写用户配置。
  private managedSource(source: string, block: string, config: TomlTable) {
    const markers = source.split(end).length - 1
    if (source.split(begin).length !== 2 || markers > 1) {
      return
    }
    if (source.includes(block)) {
      return source
    }
    const tail = end + '\n'
    const prefix = block.slice(0, -tail.length)
    const start = source.indexOf(prefix)
    if (start < 0) {
      return
    }
    const offset = start + prefix.length
    const stop = markers === 0 ? source.length : source.indexOf(tail, offset)
    if (stop < 0) {
      return
    }
    const extra = source.slice(offset, stop)
    if (extra.trim()) {
      if (!/^\s*\[marketplaces\./.test(extra)) {
        return
      }
      const tables = Object.keys(parse(extra))
      if (tables.length !== 1 || tables[0] !== 'marketplaces') {
        return
      }
    }
    const normalized = source.slice(0, offset) + tail + extra + source.slice(stop + tail.length)
    return isDeepStrictEqual(config, parse(normalized)) ? normalized : undefined
  }
  private inspect(source: string) {
    const config = parse(source)
    const servers = config.mcp_servers as Record<string, unknown> | undefined
    if (servers && Object.hasOwn(servers, 'cowork') && Object.hasOwn(servers, 'tandem_dispatch')) {
      return { mode: 'conflict' } as const
    }
    const namespace = servers && Object.hasOwn(servers, 'cowork') ? 'cowork' : 'tandem_dispatch'
    const hasEntry = servers && typeof servers === 'object' && Object.hasOwn(servers, namespace)
    if (hasEntry) {
      const entry = servers[namespace]
      const command = (entry as { command?: unknown })?.command
      const prior = typeof command === 'string' ? this.previousInstall(command) : []
      // 应用迁移和 Codex 插入市场表可能同时发生。写入时复用本次校验过的文本和配置块。
      for (const block of [this.block, ...this.legacy, ...prior]) {
        const normalized = this.managedSource(source, block, config)
        if (!normalized) {
          continue
        }
        const expected = (parse(block).mcp_servers as Record<string, unknown>)[namespace]
        if (isDeepStrictEqual(entry, expected)) {
          return {
            mode: block === this.block ? 'on' : 'upgrade',
            source: normalized,
            block,
          } as const
        }
      }
    }
    if (hasEntry || source.includes(begin) || source.includes(end)) {
      return { mode: 'conflict' } as const
    }
    return { mode: 'off' } as const
  }
  info(): Registration {
    let mode: Registration['mode'] = 'conflict'
    try {
      mode = this.inspect(load(this.file)).mode
      if (mode === 'on' && !this.server?.listening) {
        mode = 'unavailable'
      }
    } catch {}
    return { path: this.file, mode }
  }
  async ensureEnabled() {
    const { mode } = this.info()
    if (mode !== 'on' && mode !== 'conflict') {
      await this.change(true)
    }
  }
  async change(enable: boolean): Promise<Registration> {
    if (this.busy) {
      throw Error('正在修改派单设置')
    }
    this.busy = true
    try {
      const old = load(this.file)
      const current = this.inspect(old)
      const { mode } = current
      if (mode === 'conflict') {
        throw Error('请先检查同名配置')
      }
      if (enable) {
        await this.listen()
      }
      if (mode === 'upgrade' || (mode === 'on') !== enable) {
        const next =
          mode === 'off'
            ? old + this.block
            : current.source.replace(current.block, () => (enable ? this.block : ''))
        if (this.inspect(next).mode !== (enable ? 'on' : 'off') || load(this.file) !== old) {
          throw Error('配置已变更')
        }
        mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
        if (old) {
          writeFileSync(this.file + '.tandem-' + Date.now() + '-' + key() + '.bak', old, {
            flag: 'wx',
            mode: 0o600,
          })
        }
        atomic(this.file, next)
      }
      if (!enable) {
        this.close()
      }
      return this.info()
    } catch (err) {
      if (enable) {
        this.close()
      }
      throw err
    } finally {
      this.busy = false
    }
  }
  reply(input: unknown) {
    const { nonce, data } = z.strictObject({ nonce: taskID, data: response }).parse(input)
    this.pending.get(nonce)?.(data)
  }
  private forward(q: Query): Promise<Reply> {
    const nonce = key()
    return new Promise((resolve) => {
      const done = (result: Reply) => {
        this.pending.delete(nonce)
        clearTimeout(timer)
        resolve(result)
      }
      const timer = setTimeout(() => done(unavailable), 3300)
      this.pending.set(nonce, done)
      try {
        this.send({ nonce, query: q, deadline: Date.now() + 2500 })
      } catch {
        done(unavailable)
      }
    })
  }
  private async listen() {
    if (this.server?.listening) {
      return
    }
    const token = randomBytes(32).toString('hex')
    const socketPath =
      process.platform === 'win32'
        ? '\\\\.\\pipe\\tandem-' + key()
        : join((this.socketDir = mkdtempSync('/tmp/tandem-')), 'desk.sock')
    const srv = createServer(async (req, res) => {
      if (
        req.method !== 'POST' ||
        (req.url !== '/dispatch' && req.url !== '/assist') ||
        req.headers.authorization !== 'Bearer ' + token ||
        req.headers['content-type'] !== 'application/json'
      ) {
        res.writeHead(403).end()
        return
      }
      try {
        let raw = ''
        req.setEncoding('utf8')
        for await (const chunk of req) {
          raw += chunk
          if (raw.length > 16384) {
            throw Error()
          }
        }
        if (req.url === '/assist') {
          if (!this.assist || this.server !== srv || res.destroyed) {
            throw Error()
          }
          const controller = new AbortController()
          res.on('close', () => controller.abort())
          req.socket.setTimeout(125000)
          const result = await this.assist(JSON.parse(raw), controller.signal)
          if (!res.destroyed) {
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result))
          }
          return
        }
        const body = query.parse(JSON.parse(raw))
        if (this.server !== srv || this.pending.size >= 24 || res.destroyed) {
          throw Error()
        }
        this.lastActive = Date.now()
        const data = body.op === 'heartbeat' ? { alive: true } : await this.forward(body)
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
      } catch {
        res.writeHead(400).end()
      }
    })
    srv.maxConnections = 32
    srv.setTimeout(6000)
    this.server = srv
    try {
      srv.listen(socketPath)
      await once(srv, 'listening')
      atomic(this.endpoint, JSON.stringify({ socketPath, token }))
    } catch (err) {
      this.close()
      throw err
    }
  }
  close() {
    if (!this.server) {
      return
    }
    for (const done of this.pending.values()) {
      done(unavailable)
    }
    this.server.close()
    this.server.closeAllConnections()
    this.server = undefined
    this.lastActive = 0
    try {
      if (existsSync(this.endpoint)) {
        unlinkSync(this.endpoint)
      }
      if (this.socketDir) {
        rmdirSync(this.socketDir)
      }
    } catch {}
    this.socketDir = undefined
  }
}
