import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { AgentCard, Message, Task, taskStateFromJSON, taskStateToJSON } from '@a2a-js/sdk'
import { JsonRpcTransportHandler, ServerCallContext, validateVersion } from '@a2a-js/sdk/server'
import { opaqueId, type State } from '../tasks/model'
import { RpcFault, type Api, type Snapshot } from './contract'
import { failure, sdkError } from './errors'

// ProtoJSON 会强转数字、布尔值，且 oneof 会选择第一项。先校验原始报文，
// 再让 SDK 解码。标准 metadata 可接收但不传给执行器或数据库。
const requestId = z.union([z.string(), z.int(), z.null()])
const envelope = z.strictObject({
  id: requestId,
  jsonrpc: z.literal('2.0'),
  method: z.string().min(1),
  params: z.unknown().optional(),
})
const key = opaqueId.refine((value) => value.trim().length > 0)
const metadata = z.object({}).optional()
const tenant = z.literal('').optional()
const historyLength = z.int().min(0).max(2147483647).optional()

// 官方 SDK 也接受 .proto 字段原名。只规范化当前层已声明的字段，
// 不递归遍历 metadata/data，同一字段的两种拼写不可同时出现。
function wire<T extends z.ZodRawShape>(fields: T, extensible = false) {
  const aliases = Object.keys(fields)
    .filter((k) => /[A-Z]/.test(k))
    .map((k) => [k, k.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase())])
  return z.preprocess(
    (raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return raw
      }
      const item: Record<string, unknown> = { ...raw }
      for (const [name, alias] of aliases) {
        if (Object.hasOwn(item, alias)) {
          if (Object.hasOwn(item, name)) {
            throw new RpcFault(-32602)
          }
          item[name] = item[alias]
          delete item[alias]
        }
      }
      return item
    },
    extensible ? z.object(fields) : z.strictObject(fields)
  )
}
// Message / SendMessageRequest 忽略未来扩展字段。对已知的本机控制参数
// 显式报错，防止调用方误以为它们能够影响执行。
const forbidden = z.never().optional()
const localOnly = {
  room: forbidden,
  device: forbidden,
  project: forbidden,
  workspace: forbidden,
  root: forbidden,
  model: forbidden,
  assistant: forbidden,
  tool: forbidden,
  tools: forbidden,
  permissions: forbidden,
  principal: forbidden,
  binding: forbidden,
  epoch: forbidden,
  revision: forbidden,
}
const part = wire({
  text: z.string().optional(),
  mediaType: z.string().optional(),
  metadata,
  raw: z.unknown().optional(),
  data: z.unknown().optional(),
  url: z.unknown().optional(),
  filename: z.string().optional(),
})
const send = wire(
  {
    ...localOnly,
    tenant,
    metadata,
    message: wire(
      {
        ...localOnly,
        messageId: key,
        contextId: key.optional(),
        taskId: key.optional(),
        referenceTaskIds: z.array(key).max(16).optional(),
        role: z.union([z.literal('ROLE_USER'), z.literal(1)]),
        parts: z.array(part).min(1),
        extensions: z.array(z.string()).max(0).optional(),
        metadata,
      },
      true
    ),
    configuration: wire({
      historyLength,
      acceptedOutputModes: z.array(z.string()).optional(),
      returnImmediately: z.boolean().optional(),
      taskPushNotificationConfig: z.unknown().optional(),
      pushNotificationConfig: z.unknown().optional(),
    }).optional(),
  },
  true
)
const get = wire({ tenant, id: key, historyLength })
const cancel = wire({ tenant, id: key, metadata })
const list = wire({
  tenant,
  historyLength,
  pageSize: z.int().min(1).max(100).optional(),
  pageToken: z.string().max(512).optional(),
  contextId: key.optional(),
  includeArtifacts: z.boolean().optional(),
  statusTimestampAfter: z.iso.datetime({ offset: true }).optional(),
  status: z
    .union([z.string(), z.int()])
    .refine((s) => taskStateFromJSON(s) >= 0)
    .optional(),
})

function unsupported(): never {
  throw new RpcFault(-32004)
}
function noPush(): never {
  throw new RpcFault(-32003)
}
function params(method: string, value: unknown) {
  switch (method) {
    case 'SendMessage': {
      const input = send.parse(value)
      const config = input.configuration
      if (
        config?.taskPushNotificationConfig !== undefined ||
        config?.pushNotificationConfig !== undefined
      ) {
        noPush()
      }
      for (const p of input.message.parts) {
        if ([p.text, p.url, p.raw, p.data].filter((v) => v !== undefined).length !== 1) {
          throw new RpcFault(-32602)
        }
        if (
          p.text === undefined ||
          p.filename ||
          (p.mediaType && p.mediaType.toLowerCase() !== 'text/plain')
        ) {
          throw new RpcFault(-32005)
        }
      }
      const modes = config?.acceptedOutputModes
      if (
        modes?.length &&
        !modes.some((m) => ['*/*', 'text/*', 'text/plain'].includes(m.toLowerCase()))
      ) {
        throw new RpcFault(-32005)
      }
      return input
    }
    case 'GetTask':
      return get.parse(value)
    case 'CancelTask':
      return cancel.parse(value)
    case 'ListTasks':
      return list.parse(value)
    case 'SendStreamingMessage':
    case 'SubscribeToTask':
    case 'GetExtendedAgentCard':
      return unsupported()
    case 'CreateTaskPushNotificationConfig':
    case 'GetTaskPushNotificationConfig':
    case 'DeleteTaskPushNotificationConfig':
    case 'ListTaskPushNotificationConfigs':
      return noPush()
    default:
      throw new RpcFault(-32601)
  }
}

function task({ task: t, history }: Snapshot, artifacts = true) {
  const ref = { taskId: t.id, contextId: t.contextId }
  const message = t.statusText
    ? {
        ...ref,
        messageId: t.id + ':' + t.revision,
        role: 'ROLE_AGENT',
        parts: [{ text: t.statusText }],
      }
    : undefined
  return Task.fromJSON({
    id: t.id,
    contextId: t.contextId,
    status: {
      state: 'TASK_STATE_' + t.state,
      timestamp: new Date(t.updatedAt).toISOString(),
      message,
    },
    history: history.map((h) => ({
      ...ref,
      messageId: h.messageId,
      role: h.role === 'agent' ? 'ROLE_AGENT' : 'ROLE_USER',
      parts: [{ text: h.text }],
    })),
    artifacts:
      artifacts && t.artifact
        ? [
            {
              artifactId: t.artifact.id,
              parts: [{ text: t.artifact.text, mediaType: 'text/plain' }],
            },
          ]
        : [],
  })
}

function after(timestamp: string) {
  // 本地库只有毫秒精度，更细的查询起点向上取整。
  const ms = Date.parse(timestamp)
  if (!Number.isFinite(ms)) {
    throw new RpcFault(-32602)
  }
  return ms + Number(/\.\d{3}\d*[1-9]/.test(timestamp))
}

function handler(card: AgentCard, api: Api, signal: AbortSignal) {
  async function call<T>(run: () => T | Promise<T>) {
    try {
      return await run()
    } catch (error) {
      throw sdkError(error)
    }
  }
  return new JsonRpcTransportHandler({
    async getAgentCard() {
      return card
    },
    getAuthenticatedExtendedAgentCard: unsupported,
    sendMessageStream: unsupported,
    resubscribe: unsupported,
    createTaskPushNotificationConfig: noPush,
    getTaskPushNotificationConfig: noPush,
    deleteTaskPushNotificationConfig: noPush,
    listTaskPushNotificationConfigs: noPush,
    sendMessage({ message, configuration }) {
      return call(async () => {
        const { messageId, taskId, contextId, referenceTaskIds, parts } = message!
        const text = parts.map((p) => p.content?.value).join('\n')
        if (!text.trim() || text.length > 65536) {
          throw new RpcFault(-32602)
        }
        const result = await api.send(
          {
            messageId,
            text,
            taskId: taskId || undefined,
            contextId: contextId || undefined,
            referenceTaskIds: referenceTaskIds.length ? referenceTaskIds : undefined,
          },
          configuration?.returnImmediately ?? false,
          signal,
          configuration?.historyLength
        )
        if ('direct' in result) {
          const { messageId, contextId, text } = result.direct
          return Message.fromJSON({ messageId, contextId, role: 'ROLE_AGENT', parts: [{ text }] })
        }
        return task(result)
      })
    },
    getTask({ id, historyLength }) {
      return call(() => task(api.get(id, historyLength)))
    },
    cancelTask({ id }) {
      return call(async () => task(await api.cancel(id)))
    },
    listTasks(p) {
      return call(() => {
        const pageSize = p.pageSize ?? 50
        const page = api.list({
          contextId: p.contextId || undefined,
          cursor: p.pageToken || undefined,
          state: p.status
            ? (taskStateToJSON(p.status).slice('TASK_STATE_'.length) as State)
            : undefined,
          after: p.statusTimestampAfter ? after(p.statusTimestampAfter) : undefined,
          historyLength: p.historyLength,
          limit: pageSize,
          includeArtifacts: p.includeArtifacts ?? false,
        })
        return {
          tasks: page.items.map((item) => task(item, p.includeArtifacts ?? false)),
          totalSize: page.total,
          pageSize,
          nextPageToken: page.cursor ?? '',
        }
      })
    },
  })
}

export async function dispatch(
  card: AgentCard,
  version: string,
  input: unknown,
  api: Api,
  signal: AbortSignal
) {
  const rpc = envelope.safeParse(input)
  if (!rpc.success) {
    const id = z.object({ id: requestId }).safeParse(input)
    return failure(id.data?.id ?? null, -32600)
  }
  const { id, method } = rpc.data
  try {
    validateVersion(version, card, 'JSONRPC')
  } catch {
    return failure(id, -32009)
  }
  try {
    const body = { ...rpc.data, params: params(method, rpc.data.params) }
    const context = new ServerCallContext({
      user: { isAuthenticated: true, userName: api.principal ?? randomUUID() },
      requestedVersion: version,
    })
    const reply = await handler(card, api, signal).handle(body, context)
    if (Symbol.asyncIterator in reply) {
      return failure(id, -32004)
    }
    if (reply.error) {
      return failure(id, (reply.error as { code: number }).code)
    }
    return reply
  } catch (error) {
    const code =
      error instanceof RpcFault ? error.code : error instanceof z.ZodError ? -32602 : -32603
    return failure(id, code)
  }
}
