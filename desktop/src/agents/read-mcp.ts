import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { parse } from 'smol-toml'
import { z } from 'zod'
import { modelQuestion } from '../question'
import { AnalysisError } from '../auto-errors'
import Ajv from 'ajv'
import Ajv2019 from 'ajv/dist/2019'
import Ajv2020 from 'ajv/dist/2020'
import { relationSchema, relations } from './graph-query'
import { maskPrivateValues, safeAutoReply } from '../auto-reply'
import { mcpGrant, serverName, toolName, type McpGrant, type ReadTools } from './mcp-grant'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const map = z.record(z.string(), z.string())
const server = z.object({
  enabled: z.boolean().optional(),
  enabled_tools: z.array(z.string()).optional(),
  disabled_tools: z.array(z.string()).optional(),
  tools: z
    .record(
      z.string(),
      z.object({ approval_mode: z.string().optional(), enabled: z.boolean().optional() })
    )
    .optional(),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  env: map.optional(),
  env_vars: z.array(z.string()).optional(),
  url: z.string().optional(),
  http_headers: map.optional(),
  env_http_headers: map.optional(),
  bearer_token_env_var: z.string().optional(),
})
function env(name: string) {
  const value = process.env[name]
  if (!value) {
    throw Error('服务环境未就绪')
  }
  return value
}
function configurations(home: string) {
  const file = join(home, 'config.toml')
  if (!existsSync(file)) {
    return {}
  }
  return z
    .record(z.string(), z.unknown())
    .parse(parse(readFileSync(file, 'utf8')).mcp_servers ?? {})
}
// 仅主进程根据本机配置建立连接，不接受页面传入的地址、命令、参数或认证值。
function resolve(home: string, name: string) {
  serverName.parse(name)
  const raw = configurations(home)[name]
  const cfg = server.parse(raw)
  if (cfg.enabled === false || !!cfg.command === !!cfg.url) {
    throw Error('请先选择已启用的服务')
  }
  if (cfg.command) {
    const opts = {
      command: cfg.command,
      args: cfg.args ?? [],
      cwd: cfg.cwd ?? homedir(),
      env: { ...Object.fromEntries((cfg.env_vars ?? []).map((k) => [k, env(k)])), ...cfg.env },
    }
    return {
      cfg,
      revision: digest([name, raw, opts]),
      connect: () => new StdioClientTransport({ ...opts, stderr: 'ignore' }),
    }
  }
  const url = new URL(cfg.url!)
  if (
    url.username ||
    url.password ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  ) {
    throw Error('连接地址不可用')
  }
  const headers = new Headers(cfg.http_headers)
  for (const [key, variable] of Object.entries(cfg.env_http_headers ?? {})) {
    headers.set(key, env(variable))
  }
  if (cfg.bearer_token_env_var) {
    headers.set('Authorization', 'Bearer ' + env(cfg.bearer_token_env_var))
  }
  return {
    cfg,
    revision: digest([name, raw, [...headers]]),
    connect: () =>
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers, redirect: 'error' },
      }),
  }
}
export function mcpServers(home: string) {
  const entries = configurations(home)
  return Object.keys(entries)
    .filter((name) => {
      const cfg = server.safeParse(entries[name])
      return (
        serverName.safeParse(name).success &&
        cfg.success &&
        cfg.data.enabled !== false &&
        !!cfg.data.command !== !!cfg.data.url
      )
    })
    .sort()
}
type Connection = ReturnType<typeof resolve>
async function tools(client: Client, service: Connection, signal: AbortSignal) {
  const { cfg } = service
  const allowed = new Map<string, Awaited<ReturnType<Client['listTools']>>['tools'][number]>()
  const seen = new Set<string>()
  let cursor: string | undefined
  do {
    const page = await client.listTools({ cursor }, { signal, timeout: 8000 })
    for (const t of page.tools) {
      if (seen.has(t.name) || seen.size >= 512) {
        throw Error('服务返回了重复或过多的工具')
      }
      seen.add(t.name)
      const policy = cfg.tools?.[t.name]
      if (
        policy?.enabled !== false &&
        (!policy?.approval_mode || policy.approval_mode === 'approve') &&
        t.annotations?.readOnlyHint === true &&
        t.annotations.destructiveHint !== true &&
        toolName.safeParse(t.name).success &&
        (!cfg.enabled_tools || cfg.enabled_tools.includes(t.name)) &&
        !cfg.disabled_tools?.includes(t.name) &&
        JSON.stringify(t).length <= 24000
      ) {
        allowed.set(t.name, t)
      }
    }
    cursor = page.nextCursor
  } while (cursor)
  return allowed
}
async function connected<T>(
  service: Connection,
  signal: AbortSignal,
  work: (client: Client) => Promise<T>
) {
  signal.throwIfAborted()
  const client = new Client({ name: 'agents-cowork-readonly', version: '1.0.0' })
  const transport = service.connect()
  try {
    await client.connect(transport, { signal, timeout: 8000 })
    return await work(client)
  } finally {
    await client.close().catch(() => {})
  }
}
const graph = 'cowork_local_codegraph'
export async function mcpCatalog(home: string, name: string) {
  if (name === graph) {
    if (Object.hasOwn(configurations(home), name)) {
      throw Error('本机 CodeGraph 名称冲突')
    }
    return {
      server: name,
      revision: digest([name, 'v1']),
      tools: [{ name: 'calls', stamp: digest(relationSchema) }],
    }
  }
  const service = resolve(home, name)
  const signal = AbortSignal.timeout(15000)
  return connected(service, signal, async (client) => {
    const all = await tools(client, service, signal)
    return {
      server: name,
      revision: service.revision,
      tools: [...all].map(([name, t]) => ({ name, stamp: digest(t) })),
    }
  })
}

function checkCatalog(g: McpGrant, catalog: McpGrant) {
  if (
    catalog.server !== g.server ||
    catalog.revision !== g.revision ||
    g.tools.some((t) => !catalog.tools.some((row) => row.name === t.name && row.stamp === t.stamp))
  ) {
    throw Error('工具或服务已变更，请重新选择')
  }
}

export async function verifyMcpGrant(home: string, grant: McpGrant) {
  const g = mcpGrant.parse(grant)
  if (g.server !== graph && resolve(home, g.server).revision !== g.revision) {
    throw Error('服务已变更，请重新选择')
  }
  checkCatalog(g, await mcpCatalog(home, g.server))
}

// 工具输出与聊天输入的信任边界不同。先按完整内容去除敏感值，再截取模型可见的部分。
export function toolExcerpt(raw: string) {
  if (raw.length > 32768) {
    throw new AnalysisError('oversized')
  }
  const normalized = raw.normalize('NFKC').replace(/\p{Cf}/gu, '')
  let index = 0
  const masked = maskPrivateValues(normalized).replace(/\[已隐藏\]/g, () => '[凭据' + ++index + ']')
  const text = modelQuestion(masked).slice(0, 12000)
  if (!/[\p{L}\p{N}]/u.test(text.replace(/\[凭据\d+\]/g, ''))) {
    throw new AnalysisError('empty')
  }
  return text
}

async function verifyAccess(check: () => Promise<void>) {
  try {
    await check()
  } catch {
    throw new AnalysisError('grant')
  }
}

// 只给当前群成员的这一轮建立临时桥。所有原生 MCP 仍由隔离线程禁用。
export async function withReadTools<T>(
  home: string,
  grant: McpGrant,
  signal: AbortSignal,
  validate: () => Promise<void>,
  run: (bridge: ReadTools) => Promise<T>,
  root?: string
) {
  const g = mcpGrant.parse(grant)
  if (g.server === graph) {
    const check = async () => {
      signal.throwIfAborted()
      await verifyAccess(validate)
      await verifyAccess(() => verifyMcpGrant(home, g))
      signal.throwIfAborted()
    }
    await check()
    let enabled = true
    try {
      return await run({
        definitions: [
          {
            type: 'function',
            name: 'cowork_query_0',
            description: 'CodeGraph · 按精确符号名查询本项目直接调用者和被调用者，仅返回符号名。',
            inputSchema: relationSchema,
          },
        ],
        async call(name, args, stop) {
          await check()
          stop.throwIfAborted()
          if (!enabled || name !== 'cowork_query_0' || !root) {
            throw new AnalysisError('grant')
          }
          const result = relations(root, args)
          await check()
          stop.throwIfAborted()
          if (!enabled) {
            throw new AnalysisError('grant')
          }
          return toolExcerpt(result)
        },
      })
    } finally {
      enabled = false
    }
  }
  const current = () => {
    signal.throwIfAborted()
    try {
      const service = resolve(home, g.server)
      if (service.revision === g.revision) {
        return service
      }
    } catch {
      // 服务已删除或本机配置不再有效。
    }
    throw new AnalysisError('grant')
  }
  await verifyAccess(validate)
  const service = current()
  let entered = false
  return connected(service, signal, async (client) => {
    const list = await tools(client, service, AbortSignal.any([signal, AbortSignal.timeout(12000)]))
    function check(name: string, source: typeof list) {
      const t = source.get(name)
      if (!t || !g.tools.some((row) => row.name === name && row.stamp === digest(t))) {
        throw new AnalysisError('grant')
      }
      return t
    }
    const definitions = g.tools.map(({ name }, index) => {
      const t = check(name, list)
      return {
        type: 'function' as const,
        name: 'cowork_query_' + index,
        description: modelQuestion(name + ' · ' + (t.description ?? '只读查询')).slice(0, 800),
        inputSchema: t.inputSchema,
      }
    })
    let active = true
    try {
      await verifyAccess(validate)
      current()
      entered = true
      return await run({
        definitions,
        async call(id, args, stop) {
          const index = definitions.findIndex((t) => t.name === id)
          const raw = JSON.stringify(args)
          if (
            !active ||
            index < 0 ||
            raw.length > 8192 ||
            modelQuestion(raw) !== raw ||
            safeAutoReply(raw) !== raw
          ) {
            throw new AnalysisError('grant')
          }
          const name = g.tools[index].name
          try {
            const schema = definitions[index].inputSchema
            const dialect = (schema as { $schema?: string }).$schema
            const Validator =
              dialect === 'https://json-schema.org/draft/2020-12/schema' ||
              dialect === 'https://json-schema.org/draft/2020-12/schema#'
                ? Ajv2020
                : dialect === 'https://json-schema.org/draft/2019-09/schema' ||
                    dialect === 'https://json-schema.org/draft/2019-09/schema#'
                  ? Ajv2019
                  : Ajv
            const validator = new Validator({
              strict: false,
              validateFormats: false,
              ownProperties: true,
              allErrors: false,
              addUsedSchema: false,
            })
            if (validator.validate(schema, args) !== true) {
              throw new AnalysisError('arguments')
            }
          } catch {
            throw new AnalysisError('arguments')
          }
          const pending = AbortSignal.any([signal, stop, AbortSignal.timeout(15000)])
          await verifyAccess(validate)
          check(name, await tools(client, current(), pending))
          await verifyAccess(validate)
          current()
          pending.throwIfAborted()
          const result = await client.callTool({ name, arguments: args }, undefined, {
            signal: pending,
            timeout: 12000,
          })
          await verifyAccess(validate)
          current()
          pending.throwIfAborted()
          if (!active || result.isError || !Array.isArray(result.content)) {
            throw new AnalysisError('tool')
          }
          const text = result.content
            .filter((c) => c.type === 'text' && typeof c.text === 'string')
            .map((c) => c.text)
            .join('\n')
          return toolExcerpt(text)
        },
      })
    } finally {
      active = false
    }
  }).catch((error) => {
    if (entered || error instanceof AnalysisError || signal.aborted) {
      throw error
    }
    throw new AnalysisError('tool')
  })
}
