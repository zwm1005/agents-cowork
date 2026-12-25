import { unsafeReply } from '../../automatic'
import { needsInput, replyBody, type Exchange } from '../../conversation'
import { dshGroup } from '../../dsh-group'
import { modelQuestion } from '../../question'
import { canStart, visibleAgent } from '../capabilities'
import type { DriverResult, LocalInput } from '../service'

type Options = {
  agentRef: string
  resolve: Parameters<typeof dshGroup>[0]
  // 仅允许主进程从当前群、设备及原问题的授权链提取历史，不恢复个人 DSH 会话。
  history?: (input: LocalInput) => Promise<Exchange[] | undefined>
}

function manual(): DriverResult {
  return {
    state: 'completed',
    answer: { outcome: 'manual', text: 'DeepSeek Harness 建议人工跟进。' },
  }
}

function decode(answer: string, message: string): DriverResult {
  const text = answer.trim()
  if (!text || text.startsWith('COWORK_MANUAL')) {
    return manual()
  }
  if (/^COWORK_CHAT(?:[\s:：]|$)/.test(text)) {
    const reply = text
      .slice('COWORK_CHAT'.length)
      .replace(/^\s*[:：]/, '')
      .trim()
    if (!reply || /(?:不用|不必|无需|不要|别)回(?:复|我|了)|\bno reply needed\b/i.test(message)) {
      return { state: 'completed' }
    }
    if (
      reply.length > 40 ||
      unsafeReply(reply) ||
      /[\p{Cc}\p{Zl}\p{Zp}]|https?:|www\.|COWORK_|^(?:请补充|已回复|已完成|受阻)\s*·/iu.test(reply)
    ) {
      return manual()
    }
    return { state: 'completed', answer: { outcome: 'chat', text: reply } }
  }
  if (text.startsWith('COWORK_')) {
    return manual()
  }
  if (needsInput(text)) {
    const question = replyBody(text).trim()
    if (!question || question.length > 800 || unsafeReply(question)) {
      return manual()
    }
    return { state: 'inputRequired', answer: { outcome: 'clarify', text: question } }
  }
  return { state: 'completed', answer: { outcome: 'answer', text: modelQuestion(text) } }
}

/** 复用 dshGroup 的独立会话、平台验签、项目指纹核验及只允许文件审批的规则。 */
export function createDshAdapter(options: Options) {
  async function run(input: LocalInput): Promise<DriverResult> {
    const { ctx, req, access, signal, validate } = input
    const info = visibleAgent(ctx, access.agent, access.allowed)
    const fingerprint = access.dshFingerprint
    if (
      (ctx.entry !== 'group' && ctx.entry !== 'local') ||
      info.kind !== 'dsh' ||
      req.agentRef !== options.agentRef ||
      !fingerprint ||
      req.workspaceRef !== access.workspaceRef ||
      !canStart(info, req) ||
      req.sessionRef ||
      req.imageRef ||
      req.text.length > 4000
    ) {
      return { state: 'rejected' }
    }
    signal.throwIfAborted()
    await validate()
    const message = modelQuestion(req.text)
    const history = (await options.history?.(input))?.map(({ question, reply }) => ({
      question: modelQuestion(question),
      reply: modelQuestion(reply),
    }))
    const execute = dshGroup(
      async () => {
        const runtime = await options.resolve()
        if (!runtime) {
          return
        }
        await validate()
        return {
          ...runtime,
          async run(job) {
            // 保留原始目录核验，并把异步授权检查带到 DSH 的启动、提问和每次审批。
            const recheck = async () => {
              await job.validate()
              await validate()
              job.signal.throwIfAborted()
            }
            await recheck()
            return runtime.run({ ...job, validate: recheck })
          },
        }
      },
      async (device, root, request, active) => {
        if (
          device !== ctx.principal ||
          root !== access.root ||
          request.kind !== 'file' ||
          !info.features.includes('approval')
        ) {
          return false
        }
        const summary = [request.title, root, request.detail].join('\n')
        if (summary.length > 8192 || modelQuestion(summary) !== summary) {
          return false
        }
        await validate()
        active.throwIfAborted()
        const approved = await input.approve(summary)
        await validate()
        return approved === true && !active.aborted
      }
    )
    await validate()
    const answer = await execute({
      root: access.root,
      fingerprint,
      device: ctx.principal,
      text: history?.length ? JSON.stringify({ history, message }) : message,
      signal,
      validate: () => signal.throwIfAborted(),
    })
    await validate()
    signal.throwIfAborted()
    return decode(answer, req.text)
  }
  return { run }
}
