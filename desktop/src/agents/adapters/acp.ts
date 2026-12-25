import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { modelQuestion } from '../../question'
import { DiscoveryError } from '../discovery'
import type { DriverResult } from '../service'
import {
  answer,
  confirmFile,
  frame,
  id,
  stdio,
  type Frame,
  type Handshake,
  type Launch,
  type TextRun,
} from './stdio'

const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  // 不允许 Agent 借用宿主的文件或终端接口。
  params: {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'cowork', version: '1.0.0' },
  },
}
const requestId = z.union([id, z.number().int()])
const metadata = z.object({
  agentCapabilities: z.object({ loadSession: z.boolean().optional() }),
  agentInfo: z.object({ version: id.max(128) }).optional(),
})
function response(data: Frame, expected: number) {
  if (data.jsonrpc !== '2.0' || data.id !== expected || data.method || data.error) {
    throw Error('ACP 响应不匹配')
  }
  return frame.parse(data.result)
}
function handshake(data: Frame): Handshake {
  const result = response(data, 1)
  if (result.protocolVersion !== 1) {
    throw new DiscoveryError('unsupportedVersion')
  }
  const { agentCapabilities, agentInfo } = metadata.parse(result)
  return {
    protocol: 'ACP 1',
    version: agentInfo?.version ?? '未声明',
    loadSession: agentCapabilities.loadSession === true,
  }
}
// OpenCode 的固定入口也用于首次探测。握手阶段不拉取模型或加载项目配置。
export const openCodeFlags = {
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_DISABLE_MODELS_FETCH: '1',
  OPENCODE_DISABLE_PROJECT_CONFIG: '1',
  OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
  OPENCODE_DISABLE_CLAUDE_CODE: '1',
  OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
  OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
}

export function probeAcp(launch: Launch) {
  const env =
    launch.args.length === 1 && launch.args[0] === 'acp'
      ? { ...launch.env, ...openCodeFlags }
      : launch.env
  return stdio<Handshake>({ ...launch, env }, (io) => {
    io.send(initialize)
    return {
      message(data) {
        if (!data.method || data.id !== undefined) {
          io.finish(handshake(data))
        }
      },
    }
  })
}

const permission = z.object({
  sessionId: id,
  toolCall: z.looseObject({ toolCallId: id }),
  options: z
    .array(
      z.object({
        optionId: id,
        kind: z.enum(['allow_once', 'allow_always', 'reject_once', 'reject_always']),
      })
    )
    .max(16),
})
const cancelled = { outcome: 'cancelled' }
type Outcome = typeof cancelled | { outcome: 'selected'; optionId: string }

// 一个进程只处理一个已授权会话的一轮。重放的历史、思考和工具输出不作为正文发出。
export async function runAcp(
  launch: Launch,
  run: TextRun,
  textOnly = false
): Promise<DriverResult> {
  const { input } = run
  let submitted = false
  try {
    return await stdio<DriverResult>(launch, (io) => {
      let phase: 'init' | 'session' | 'prompt' = 'init'
      let session = run.session
      let text = ''
      let pending: string | number | undefined
      const tools = new Map<string, Frame>()
      const answered = new Set<string>()
      const seen = new Set<string | number>()
      const respond = (outcome: Outcome) => {
        if (pending !== undefined) {
          io.send({ jsonrpc: '2.0', id: pending, result: { outcome } })
          pending = undefined
        }
      }
      async function approve(data: Frame) {
        const key = requestId.parse(data.id)
        if (seen.has(key) || seen.size >= 256) {
          throw Error('重复的 ACP 审批')
        }
        seen.add(key)
        pending = key
        const parsed = permission.safeParse(data.params)
        if (
          !parsed.success ||
          phase !== 'prompt' ||
          launch.signal.aborted ||
          parsed.data.sessionId !== session
        ) {
          respond(cancelled)
          return
        }
        const { options, toolCall } = parsed.data
        const tool = tools.get(toolCall.toolCallId)
        const once = options.filter((item) => item.kind === 'allow_once')
        const deny = options.find((item) => item.kind === 'reject_once')
        const unique = new Set(options.map((item) => item.optionId)).size === options.length
        if (!unique || answered.has(toolCall.toolCallId)) {
          respond(cancelled)
          return
        }
        answered.add(toolCall.toolCallId)
        let allowed = false
        if (
          once.length === 1 &&
          tool &&
          tool.kind === 'edit' &&
          tool.status === 'pending' &&
          (!toolCall.kind || toolCall.kind === tool.kind) &&
          (!toolCall.rawInput || isDeepStrictEqual(toolCall.rawInput, tool.rawInput))
        ) {
          const raw = frame.safeParse(tool.rawInput)
          if (raw.success && !textOnly) {
            allowed = await confirmFile(run, 'ACP 请求修改文件', raw.data)
          }
        }
        const chosen = allowed ? once[0] : deny
        respond(
          !launch.signal.aborted && chosen
            ? { outcome: 'selected', optionId: chosen.optionId }
            : cancelled
        )
      }
      function update(params: Frame) {
        if (!session || params.sessionId !== session || phase === 'init') {
          throw Error('ACP 会话不匹配')
        }
        if (phase !== 'prompt' || launch.signal.aborted) {
          return
        }
        const update = frame.parse(params.update)
        if (update.sessionUpdate === 'agent_message_chunk') {
          const content = frame.parse(update.content)
          if (content.type === 'text') {
            const delta = z.string().parse(content.text)
            text += delta
            if (text.length > 2_000_000) {
              throw Error('ACP 输出过长')
            }
            input.emit(delta)
          }
        } else if (
          update.sessionUpdate === 'tool_call' ||
          update.sessionUpdate === 'tool_call_update'
        ) {
          const key = id.parse(update.toolCallId)
          if (textOnly) {
            throw Error('文字会话不接受工具调用')
          }
          const last = tools.get(key)
          if ((update.sessionUpdate === 'tool_call') === !!last || tools.size > 256) {
            throw Error('ACP 工具调用顺序错误')
          }
          tools.set(key, { status: 'pending', ...last, ...update })
        }
      }
      io.send(initialize)
      return {
        async message(data) {
          if (data.jsonrpc !== '2.0') {
            throw Error('ACP 协议错误')
          }
          if (data.method === 'session/request_permission') {
            return approve(data)
          }
          if (data.method !== undefined) {
            if (data.id !== undefined) {
              io.send({
                jsonrpc: '2.0',
                id: requestId.parse(data.id),
                error: { code: -32601, message: 'Unsupported method' },
              })
            } else if (data.method === 'session/update') {
              update(frame.parse(data.params))
            }
            return
          }
          if (phase === 'init') {
            const actual = handshake(data)
            if (!isDeepStrictEqual(run.handshake, actual) || (session && !actual.loadSession)) {
              throw new DiscoveryError('changed')
            }
            await input.validate()
            launch.signal.throwIfAborted()
            phase = 'session'
            io.send({
              jsonrpc: '2.0',
              id: 2,
              method: session ? 'session/load' : 'session/new',
              params: {
                cwd: launch.cwd,
                mcpServers: [],
                ...(session ? { sessionId: session } : {}),
              },
            })
          } else if (phase === 'session') {
            if (data.id === 2 && data.error && frame.parse(data.error).code === -32000) {
              io.finish({ state: 'authRequired' })
              return
            }
            const ready = response(data, 2)
            if (session && ready.sessionId !== undefined && session !== ready.sessionId) {
              throw Error('ACP 无法恢复原会话')
            }
            session = id.parse(session ?? ready.sessionId)
            await input.validate()
            launch.signal.throwIfAborted()
            phase = 'prompt'
            submitted = true
            io.send({
              jsonrpc: '2.0',
              id: 3,
              method: 'session/prompt',
              params: {
                sessionId: session,
                prompt: [{ type: 'text', text: modelQuestion(input.req.text) }],
              },
            })
            run.started?.()
          } else {
            const complete = response(data, 3)
            if (complete.stopReason === 'cancelled') {
              io.finish({ state: 'cancelled' })
              return
            }
            if (launch.signal.aborted) {
              io.finish({ state: 'unknown' })
              return
            }
            if (complete.stopReason !== 'end_turn') {
              io.finish({ state: 'failed' })
              return
            }
            await input.validate()
            if (session && run.handshake.loadSession) {
              await run.save?.(session)
            }
            io.finish(answer(text))
          }
        },
        // 先等原生程序关闭模型连接并回复原轮次。保留服务 10 秒停止期限内的进程回收时间。
        cancelTimeoutMs: 4000,
        cancel() {
          if (submitted) {
            io.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: session } })
            respond(cancelled)
          } else {
            io.finish({ state: 'cancelled' })
          }
        },
      }
    })
  } catch {
    return { state: submitted ? 'unknown' : launch.signal.aborted ? 'cancelled' : 'failed' }
  }
}
