import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual, promisify } from 'node:util'
import { z } from 'zod'
import { modelQuestion } from '../../question'
import { DiscoveryError } from '../discovery'
import type { DriverResult } from '../service'
import { verifyClaudeAccount } from './claude-identity'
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

export { claudeIdentity } from './claude-identity'

const execute = promisify(execFile)
const request = (subtype: string) => ({
  type: 'control_request',
  request_id: randomUUID(),
  request: { subtype },
})
const required = [
  '--input-format',
  '--output-format',
  '--include-partial-messages',
  '--setting-sources',
  '--strict-mcp-config',
  '--tools',
  '--no-session-persistence',
  '--safe-mode',
  '--disable-slash-commands',
  '--permission-mode',
  '--disallowedTools',
  '--settings',
]
const initResponse = z.object({ subtype: z.literal('success'), request_id: id, response: frame })
// Claude Code 的 interrupt 成功回执可以省略 response，initialize 仍须返回协议对象。
const interruptResponse = initResponse.extend({ response: frame.optional() })
function options(files: boolean, session?: string, persist = false) {
  return [
    '-p',
    '--verbose',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--include-partial-messages',
    '--permission-prompt-tool',
    'stdio',
    '--safe-mode',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--permission-mode',
    'default',
    '--setting-sources',
    '',
    '--disallowedTools',
    'Read(**)',
    ...(files ? ['--settings', JSON.stringify({ permissions: { ask: ['Write', 'Edit'] } })] : []),
    '--tools',
    files ? 'Edit,Write' : '',
    ...(session ? ['--resume', session] : persist ? [] : ['--no-session-persistence']),
  ]
}
function verify(data: Frame, key: string) {
  const reply = initResponse.parse(data.response)
  if (data.type !== 'control_response' || reply.request_id !== key) {
    throw new DiscoveryError('unsupportedVersion')
  }
  return reply.response
}

// 部分版本在帮助中隐藏 --permission-prompt-tool。保留实际启动参数并检查
// initialize 双向回执。没有工具审批实测记录时仍禁止委托和文件工具。
export async function probeClaude(launch: Launch): Promise<Handshake> {
  const command = async (arg: string) =>
    (
      await execute(launch.executable, [arg], {
        cwd: launch.cwd,
        env: launch.env,
        signal: launch.signal,
        timeout: 5000,
        maxBuffer: 256 * 1024,
        windowsHide: true,
      })
    ).stdout
  const version = (await command('--version'))
    .trim()
    .match(/^([0-9]+\.[0-9]+\.[0-9]+(?:-[\w.]+)?)\b/)?.[1]
  const flags = new Set((await command('--help')).match(/--[\w-]+/g))
  if (!version || required.some((flag) => !flags.has(flag))) {
    throw new DiscoveryError('unsupportedVersion')
  }
  return stdio<Handshake>({ ...launch, args: options(false) }, (io) => {
    const init = request('initialize')
    io.send(init)
    return {
      message(data) {
        if (data.type === 'system' || data.type === 'keep_alive') {
          return
        }
        verify(data, init.request_id)
        io.finish({ protocol: 'Claude stream-json', version, loadSession: flags.has('--resume') })
      },
    }
  })
}

const permission = z.object({
  subtype: z.literal('can_use_tool'),
  tool_name: z.enum(['Edit', 'Write']),
  tool_use_id: id,
  input: frame,
})
const safeSession = z.object({
  permissionMode: z.literal('default'),
  apiKeySource: z.enum(['none', 'ANTHROPIC_API_KEY']),
  mcp_servers: z.tuple([]),
  plugins: z.tuple([]),
  skills: z.tuple([]),
  slash_commands: z.tuple([]),
})
const write = z.strictObject({ file_path: z.string(), content: z.string() })
const edit = z.strictObject({
  file_path: z.string(),
  old_string: z.string(),
  new_string: z.string(),
  replace_all: z.boolean().optional(),
})

// Claude 2.1.197 即使关闭工具也会把 @路径 展开成文件附件。以字面量传递特殊输入，
// 另用 Read(**) 禁止隐式读取。禁用斜杠指令时仍不能信任输入中的命令前缀。
function question(text: string) {
  const value = modelQuestion(text)
  if (value.includes('@') || /^\s*[!/]/.test(value)) {
    return '用户问题（JSON 字符串）：' + JSON.stringify(value).replaceAll('@', '\\u0040')
  }
  return value
}

export async function runClaude(launch: Launch, run: TextRun): Promise<DriverResult> {
  const { input, session } = run
  if (
    (session && (!run.handshake.loadSession || !z.uuid().safeParse(session).success)) ||
    (run.fileApproval &&
      (launch.cwd !== input.access.root ||
        !input.access.allowed.includes('approval') ||
        !input.access.agent.features.includes('approval'))) ||
    (input.ctx && input.ctx.entry !== 'local' && !run.claudeAccount)
  ) {
    return { state: 'rejected' }
  }
  const args = options(run.fileApproval, session, !!run.save)
  let submitted = false
  const auth = run.claudeAccount
    ? await verifyClaudeAccount(launch, run.claudeAccount, !!session || !!run.save)
    : undefined
  if (auth === false) {
    return { state: launch.signal.aborted ? 'cancelled' : 'authRequired' }
  }
  try {
    const account = auth?.matches
    const runtime = auth?.launch ?? launch
    launch.signal.throwIfAborted()
    return await stdio<DriverResult>({ ...runtime, args }, (io) => {
      const init = request('initialize')
      const interrupt = request('interrupt')
      const tools = new Map<string, Frame>()
      const seen = new Set<string>()
      const answered = new Set<string>()
      let sessionId: string | undefined
      let initializedAccount: unknown
      let interrupted = false
      let text = ''
      let authRequired = false
      io.send(init)
      async function approve(data: Frame) {
        const key = id.parse(data.request_id)
        if (answered.has(key) || answered.size >= 256) {
          throw Error('重复的 Claude 授权请求')
        }
        answered.add(key)
        const req = permission.safeParse(data.request)
        let allowed = false
        if (req.success && sessionId && !launch.signal.aborted) {
          const { tool_use_id, tool_name, input } = req.data
          const tool = tools.get(tool_use_id)
          tools.delete(tool_use_id)
          const file = (tool_name === 'Write' ? write : edit).safeParse(input)
          if (
            tool &&
            tool.name === tool_name &&
            isDeepStrictEqual(tool.input, input) &&
            file.success &&
            !file.data.file_path.startsWith('~')
          ) {
            allowed = await confirmFile(run, 'Claude Code · ' + tool_name, input)
          }
        }
        io.send({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: key,
            response:
              allowed &&
              req.success &&
              !launch.signal.aborted &&
              (!account || account(initializedAccount))
                ? { behavior: 'allow', updatedInput: req.data.input }
                : { behavior: 'deny', message: 'Not approved' },
          },
        })
      }
      return {
        async message(data) {
          if (data.type === 'keep_alive' || data.type === 'rate_limit_event') {
            return
          }
          if (data.type === 'control_response') {
            if (submitted) {
              if (!launch.signal.aborted) {
                throw Error('无对应请求的控制消息')
              }
              if (
                interrupted ||
                interruptResponse.parse(data.response).request_id !== interrupt.request_id
              ) {
                throw Error('Claude 停止回执不匹配')
              }
              interrupted = true
              return
            }
            initializedAccount = verify(data, init.request_id).account
            await input.validate()
            if (account && !account(initializedAccount)) {
              io.finish({ state: 'authRequired' })
              return
            }
            launch.signal.throwIfAborted()
            submitted = true
            io.send({
              type: 'user',
              session_id: session ?? '',
              parent_tool_use_id: null,
              message: {
                role: 'user',
                content: [{ type: 'text', text: question(input.req.text) }],
              },
            })
            return
          }
          if (data.session_id !== undefined && sessionId && data.session_id !== sessionId) {
            throw Error('Claude 会话不匹配')
          }
          if (data.type === 'control_request') {
            return approve(data)
          }
          if (data.type === 'system') {
            if (data.subtype === 'init') {
              if (
                sessionId ||
                !submitted ||
                (session && session !== data.session_id) ||
                (auth &&
                  (!safeSession.safeParse(data).success ||
                    data.apiKeySource !== auth.keySource ||
                    data.cwd !== launch.cwd)) ||
                (data.cwd !== undefined && data.cwd !== launch.cwd)
              ) {
                throw Error('Claude 初始化与授权不一致')
              }
              sessionId = id.parse(data.session_id)
              const enabled = z.array(z.string()).parse(data.tools)
              if (enabled.some((tool) => !run.fileApproval || !['Edit', 'Write'].includes(tool))) {
                throw Error('Claude 启用了未授权的工具')
              }
              run.started?.()
            }
            return
          }
          if (
            !submitted ||
            !sessionId ||
            data.session_id !== sessionId ||
            data.parent_tool_use_id
          ) {
            throw Error('Claude 消息来源无效')
          }
          if (data.type === 'stream_event' && !launch.signal.aborted) {
            const event = frame.parse(data.event)
            if (event.type === 'content_block_delta') {
              const delta = frame.parse(event.delta)
              if (delta.type === 'text_delta') {
                input.emit(z.string().parse(delta.text))
              }
            }
          } else if (data.type === 'assistant') {
            const content = z.array(frame).parse(frame.parse(data.message).content)
            text = content
              .filter((block) => block.type === 'text')
              .map((block) => z.string().parse(block.text))
              .join('')
            authRequired = data.error === 'authentication_failed'
            for (const block of content) {
              if (block.type === 'tool_use') {
                const key = id.parse(block.id)
                if (seen.has(key) || seen.size >= 256) {
                  throw Error('Claude 工具调用无效')
                }
                seen.add(key)
                tools.set(key, block)
              }
            }
          } else if (data.type === 'result') {
            if (launch.signal.aborted) {
              io.finish({ state: interrupted && data.is_error === true ? 'cancelled' : 'unknown' })
              return
            }
            if (data.is_error !== false || data.subtype !== 'success') {
              io.finish({ state: authRequired ? 'authRequired' : 'failed' })
              return
            }
            await input.validate()
            if (account && !account(initializedAccount)) {
              io.finish({ state: 'authRequired' })
              return
            }
            // result 是完整答案，不能和已发布的 stream_event 再拼一次。
            const result = answer(z.string().parse(data.result ?? text))
            if (result.state === 'completed') {
              await run.save?.(z.uuid().parse(sessionId))
            }
            io.finish(result)
          }
        },
        cancel() {
          if (submitted) {
            io.send(interrupt)
          } else {
            io.finish({ state: 'cancelled' })
          }
        },
      }
    })
  } catch {
    return { state: submitted ? 'unknown' : launch.signal.aborted ? 'cancelled' : 'failed' }
  } finally {
    auth?.close()
  }
}
