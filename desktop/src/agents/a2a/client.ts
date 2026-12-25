import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  AgentCard,
  CancelTaskRequest,
  GetTaskRequest,
  Role,
  SendMessageRequest,
  TaskState,
  type Message,
  type Part,
  type Task,
} from '@a2a-js/sdk'
import { ClientFactory, JsonRpcTransportFactory } from '@a2a-js/sdk/client'
import { z } from 'zod'
import type { Cipher } from '../../tasks/store'
import { ref } from '../contracts'
import { digest } from '../journal'
import type { DiscoveredAgent } from './card'

// 仅在主进程传递已授权实例和不透明的主体摘要。业务代码不能传地址、请求头或原生任务号。
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const scopeSchema = z.strictObject({
  agentRef: ref,
  ownerKey: hash,
  identity: z.string().min(1).max(1024),
})
export type RemoteScope = z.infer<typeof scopeSchema>
export type RemoteConnection = {
  agentRef: string
  discovery: DiscoveredAgent
  endpointRevision: number
  credentialRevision: number
  fetchImpl: typeof fetch
}
type Options = {
  db: DatabaseSync
  vault: () => Cipher
  // 每次操作由主进程重验当前主体、授权及实例，再返回绑定了凭据和授权检查的受限 fetch。
  connect(
    scope: RemoteScope,
    operation: 'send' | 'control'
  ): Promise<RemoteConnection | undefined> | RemoteConnection | undefined
}
const sendInput = z.strictObject({
  runId: z.uuid(),
  requestKey: hash,
  text: z
    .string()
    .min(1)
    .max(65536)
    .refine((value) => !!value.trim() && !value.includes('\0')),
  continuationRef: z.uuid().optional(),
})
const opaque = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[^\p{C}]+$/u)
const taskKey = z.strictObject({ id: opaque, contextId: opaque })
// protobuf 的 fromJSON 会将对象或数字强制转换成字符串，且在 oneof 冲突时择一使用。
// 在 SDK 解包之前先限定需要信任的原始字段。未使用的历史、扩展及元数据不参与显示。
const wireParts = z.array(
  z
    .object({
      text: z.string().optional(),
      url: z.string().optional(),
      raw: z.string().optional(),
      data: z.unknown().optional(),
    })
    .refine((p) => Object.keys(p).length === 1)
)
const wireMessage = z.object({
  messageId: opaque,
  contextId: opaque,
  taskId: opaque.optional(),
  parts: wireParts,
})
const wireTask = z.object({
  id: opaque,
  contextId: opaque,
  status: z.object({ message: wireMessage.optional() }),
  artifacts: z.array(z.object({ parts: wireParts })).optional(),
})
const wireResult = z.union([
  z.object({ message: wireMessage, task: z.never().optional() }),
  z.object({ task: wireTask, message: z.never().optional() }),
  wireTask,
])
const state = z.enum([
  'submitted',
  'working',
  'inputRequired',
  'authRequired',
  'completed',
  'failed',
  'cancelled',
  'rejected',
  'unknown',
])
const record = z.strictObject({
  version: z.literal(1),
  runId: z.uuid(),
  requestKey: hash,
  owner: hash,
  lineage: hash,
  binding: hash,
  messageId: z.uuid(),
  seq: z.number().int().positive(),
  state,
  task: taskKey.optional(),
  continuationRef: z.uuid().optional(),
  consumedBy: hash.optional(),
  problem: z.enum(['credentials', 'agentAuth', 'unsupportedContent']).optional(),
})
type Row = z.infer<typeof record>
export type RemoteStatus = {
  state: Row['state']
  seq: number
  canQuery: boolean
  continuationRef?: string
  problem?: Row['problem']
  text?: string
}

const terminal = (s: Row['state']) => ['completed', 'failed', 'cancelled', 'rejected'].includes(s)
const sameTask = (a: NonNullable<Row['task']>, b: NonNullable<Row['task']>) =>
  a.id === b.id && a.contextId === b.contextId
const owner = (scope: RemoteScope) => digest(scopeSchema.parse(scope))
function snapshot(row: Row, text?: string): RemoteStatus {
  return {
    state: row.state,
    seq: row.seq,
    canQuery: !!row.task && !terminal(row.state) && !row.consumedBy,
    ...(row.state === 'inputRequired' && !row.consumedBy
      ? { continuationRef: row.continuationRef }
      : {}),
    ...(row.problem ? { problem: row.problem } : {}),
    ...(text ? { text } : {}),
  }
}

function stateOf(task: Task): Row['state'] {
  switch (task.status?.state) {
    case TaskState.TASK_STATE_SUBMITTED:
      return 'submitted'
    case TaskState.TASK_STATE_WORKING:
      return 'working'
    case TaskState.TASK_STATE_COMPLETED:
      return 'completed'
    case TaskState.TASK_STATE_FAILED:
      return 'failed'
    case TaskState.TASK_STATE_REJECTED:
      return 'rejected'
    case TaskState.TASK_STATE_CANCELED:
      return 'cancelled'
    case TaskState.TASK_STATE_INPUT_REQUIRED:
      return 'inputRequired'
    case TaskState.TASK_STATE_AUTH_REQUIRED:
      return 'authRequired'
    default:
      return 'unknown'
  }
}

// 不向调用者传出历史、文件链接、结构化结果、认证要求的详情或 SDK 原始错误。
function textParts(parts: Part[]) {
  const result: string[] = []
  for (const part of parts) {
    if (
      part.content?.$case !== 'text' ||
      part.filename ||
      (part.mediaType &&
        !/^text\/plain(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(part.mediaType))
    ) {
      return
    }
    result.push(part.content.value)
  }
  const value = result.join('\n')
  if (value.trim() && value.length <= 2_000_032 && !value.includes('\0')) {
    return value
  }
}

function agentText(msg: Message | undefined, task?: Row['task']) {
  if (
    !msg ||
    msg.role !== Role.ROLE_AGENT ||
    !msg.messageId ||
    !msg.contextId ||
    (task && msg.contextId !== task.contextId) ||
    (msg.taskId && msg.taskId !== task?.id)
  ) {
    return
  }
  return textParts(msg.parts)
}

function receive(row: Row, result: Task | Message) {
  let text: string | undefined
  delete row.problem
  if ('messageId' in result) {
    text = agentText(result, row.task)
    row.state = 'completed'
  } else {
    const task = taskKey.parse({ id: result.id, contextId: result.contextId })
    if (row.task && !sameTask(row.task, task)) {
      throw Error('远端任务标识已变化')
    }
    row.task = task
    row.state = stateOf(result)
    if (row.state === 'inputRequired') {
      text = agentText(result.status?.message, task)
      if (text) {
        row.continuationRef ??= randomUUID()
      } else {
        delete row.continuationRef
      }
    } else if (row.state === 'authRequired') {
      row.problem = 'agentAuth'
    } else if (row.state === 'completed') {
      text = result.artifacts.length
        ? textParts(result.artifacts.flatMap((artifact) => artifact.parts))
        : agentText(result.status?.message, task)
    }
  }
  if (!text && (row.state === 'completed' || row.state === 'inputRequired')) {
    row.problem = 'unsupportedContent'
  }
  return text
}

class CredentialsError extends Error {}
async function sdk(connection: RemoteConnection) {
  const { discovery, fetchImpl } = connection
  const { endpoint: url, tenant, protocolBinding, protocolVersion } = discovery
  if (
    protocolBinding !== 'JSONRPC' ||
    protocolVersion !== '1.0' ||
    new URL(url).protocol !== 'https:' ||
    typeof fetchImpl !== 'function'
  ) {
    throw Error('服务不支持 A2A 1.0 文本调用')
  }
  // 只交给 SDK 已经发现并绑定的唯一接口，拒绝 SDK 回退到其他地址或全局 fetch。
  const card = AgentCard.fromJSON({
    name: discovery.name,
    version: discovery.version,
    capabilities: {},
    supportedInterfaces: [{ url, protocolBinding, protocolVersion, tenant }],
  })
  const guarded: typeof fetch = async (input, init) => {
    if (String(input) !== url || init?.method !== 'POST') {
      throw Error('未授权的远程操作')
    }
    const response = await fetchImpl(input, init)
    if (response.status === 401 || response.status === 403) {
      throw new CredentialsError()
    }
    if (!response.ok) {
      return response
    }
    const body = await response.json()
    if ('result' in body && !wireResult.safeParse(body.result).success) {
      throw Error('远程结果不符合消息或任务格式')
    }
    return Response.json(body)
  }
  return new ClientFactory({
    transports: [new JsonRpcTransportFactory({ fetchImpl: guarded })],
  }).createFromAgentCard(card)
}

function binding(c: Omit<RemoteConnection, 'fetchImpl'>) {
  const d = c.discovery
  return digest([
    c.agentRef,
    c.endpointRevision,
    c.credentialRevision,
    d.endpoint,
    d.tenant,
    d.bindingDigest,
  ])
}

export class A2ATextClient {
  private db: DatabaseSync
  private inFlight = new Set<Row>()
  constructor(private options: Options) {
    this.db = options.db
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_outbound_v1(
        run TEXT PRIMARY KEY, request TEXT NOT NULL UNIQUE, ref TEXT UNIQUE,
        seq INTEGER NOT NULL, body BLOB NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS agent_outbound_claim_v1(
        task TEXT PRIMARY KEY, lineage TEXT NOT NULL
      ) STRICT;
    `)
  }

  private seal(row: Row) {
    return this.options.vault().seal(JSON.stringify(record.parse(row)))
  }

  private open(raw: Record<string, unknown>) {
    const row = record.parse(
      JSON.parse(this.options.vault().open(Buffer.from(raw.body as Uint8Array)))
    )
    if (
      row.runId !== raw.run ||
      row.seq !== raw.seq ||
      row.requestKey !== raw.request ||
      (row.continuationRef ?? null) !== raw.ref
    ) {
      throw Error('远程任务归属已变更')
    }
    return row
  }

  private read(scope: RemoteScope, key: 'run' | 'ref', id: string) {
    const raw = this.db
      .prepare('SELECT * FROM agent_outbound_v1 WHERE ' + key + '=?')
      .get(z.uuid().parse(id))
    if (!raw) {
      throw Error('没有已授权的远程任务')
    }
    const row = this.open(raw)
    if (row.owner !== owner(scope)) {
      throw Error('远程任务归属已变更')
    }
    return row
  }

  // 仅在更换绑定时检查。保留任务密文，重启后也要识别尚可查询、补充或取消的任务。
  hasActive(agentRef: string, remote: Omit<RemoteConnection, 'agentRef' | 'fetchImpl'>) {
    const key = binding({ ...remote, agentRef })
    for (const row of this.inFlight) {
      if (row.binding === key) {
        return true
      }
    }
    try {
      for (const raw of this.db.prepare('SELECT * FROM agent_outbound_v1').iterate()) {
        const row = this.open(raw)
        if (row.binding === key && snapshot(row).canQuery) {
          return true
        }
      }
      return false
    } catch {
      throw Error('无法核验远程任务状态')
    }
  }

  private save(row: Row) {
    const previous = row.seq++
    if (row.state !== 'inputRequired') {
      delete row.continuationRef
    }
    const saved = this.db
      .prepare('UPDATE agent_outbound_v1 SET ref=?,seq=?,body=? WHERE run=? AND seq=?')
      .run(row.continuationRef ?? null, row.seq, this.seal(row), row.runId, previous)
    return saved.changes === 1
  }

  status(scope: RemoteScope, runId: string) {
    return snapshot(this.read(scope, 'run', runId))
  }

  // 已批准的本轮提交仍可通过服务的末次校验，其他请求不能复用同一补充凭据。
  canContinue(scope: RemoteScope, continuationRef: string, requestKey: string) {
    try {
      const row = this.read(scope, 'ref', continuationRef)
      return (
        !!row.task &&
        row.state === 'inputRequired' &&
        (!row.consumedBy || row.consumedBy === requestKey)
      )
    } catch {
      return false
    }
  }

  private async connect(scope: RemoteScope, operation: 'send' | 'control') {
    const c = await this.options.connect(scopeSchema.parse(scope), operation)
    if (!c || c.agentRef !== scope.agentRef) {
      throw Error('远程服务未授权')
    }
    return c
  }

  async send(scope: RemoteScope, input: z.infer<typeof sendInput>, signal?: AbortSignal) {
    const { runId, requestKey, text, continuationRef } = sendInput.parse(input)
    const connection = await this.connect(scope, 'send')
    const client = await sdk(connection)
    signal?.throwIfAborted()
    // 在同一个短事务里一次性占用补充引用和请求键。即使进程发送后退出也不能重发。
    const row: Row = {
      version: 1,
      runId,
      requestKey,
      owner: owner(scope),
      lineage: digest([owner(scope), runId]),
      binding: binding(connection),
      seq: 1,
      state: 'unknown',
      messageId: randomUUID(),
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (continuationRef) {
        const previous = this.read(scope, 'ref', continuationRef)
        if (
          previous.state !== 'inputRequired' ||
          !previous.task ||
          previous.consumedBy ||
          previous.binding !== row.binding
        ) {
          throw Error('不允许补充该任务')
        }
        previous.consumedBy = requestKey
        if (!this.save(previous)) {
          throw Error('补充凭据已失效')
        }
        row.task = previous.task
        row.lineage = previous.lineage
      }
      this.db
        .prepare('INSERT INTO agent_outbound_v1 VALUES(?,?,NULL,1,?)')
        .run(runId, requestKey, this.seal(row))
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return this.update(scope, row, () =>
      client.sendMessage(
        SendMessageRequest.fromJSON({
          message: {
            role: 'ROLE_USER',
            messageId: row.messageId,
            parts: [{ text }],
            ...(row.task ? { taskId: row.task.id, contextId: row.task.contextId } : {}),
          },
          configuration: {
            returnImmediately: true,
            historyLength: 0,
            acceptedOutputModes: ['text/plain'],
          },
        }),
        { signal }
      )
    )
  }

  get(scope: RemoteScope, runId: string, signal?: AbortSignal) {
    return this.check(scope, runId, false, signal)
  }
  async cancel(scope: RemoteScope, runId: string, signal?: AbortSignal) {
    const result = await this.check(scope, runId, true, signal)
    if (result.canQuery && result.state === 'unknown' && !signal?.aborted) {
      return this.get(scope, runId, signal)
    }
    return result
  }

  private async check(scope: RemoteScope, runId: string, cancel: boolean, signal?: AbortSignal) {
    const connection = await this.connect(scope, 'control')
    const client = await sdk(connection)
    const row = this.read(scope, 'run', runId)
    if (row.binding !== binding(connection) || row.consumedBy) {
      throw Error('远程任务的服务或授权已变更')
    }
    if (!row.task || terminal(row.state)) {
      return snapshot(row)
    }
    const id = row.task.id
    return this.update(scope, row, () =>
      cancel
        ? client.cancelTask(CancelTaskRequest.fromJSON({ id }), { signal })
        : client.getTask(GetTaskRequest.fromJSON({ id, historyLength: 0 }), { signal })
    )
  }

  private async update(scope: RemoteScope, row: Row, run: () => Promise<Task | Message>) {
    let text: string | undefined
    const original = row.task
    this.inFlight.add(row)
    try {
      text = receive(row, await run())
      if (row.task) {
        // 同一服务不能通过重复返回另一人的任务 ID，把查询、补充或取消串到旧任务。
        const task = digest([row.binding, row.task.id])
        const lineage = digest([row.lineage, row.task.contextId])
        this.db
          .prepare('INSERT OR IGNORE INTO agent_outbound_claim_v1 VALUES(?,?)')
          .run(task, lineage)
        const claimed = this.db
          .prepare('SELECT lineage FROM agent_outbound_claim_v1 WHERE task=?')
          .get(task)
        if (claimed?.lineage !== lineage) {
          throw Error('远程任务编号重复')
        }
      }
    } catch (error) {
      text = undefined
      row.task = original
      delete row.problem
      if (error instanceof CredentialsError) {
        row.state = 'authRequired'
        row.problem = 'credentials'
      } else {
        row.state = 'unknown'
      }
    } finally {
      this.inFlight.delete(row)
    }
    // 取消、查询与迟到结果竞争时，只接受先落库的修订。未知状态不触发第二次发送。
    if (!this.save(row)) {
      return this.status(scope, row.runId)
    }
    return snapshot(row, text)
  }
}
