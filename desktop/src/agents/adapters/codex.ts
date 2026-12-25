import { answer } from './stdio'
import { runCodexProject, type ProjectOptions } from './codex-project'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { appRunner, type Approval, type Infer, type LocalTask } from '../../app-runner'
import { unsafeReply } from '../../automatic'
import type { NetworkProvider } from '../../codex-network'
import { needsInput, replyBody, type Exchange } from '../../conversation'
import { screenshot, type ResumeTarget } from '../../protocol'
import { modelQuestion } from '../../question'
import type { OnStage } from '../../tasks/activity'
import { canStart, visibleAgent } from '../capabilities'
import { analysis, analysisRequest, decision, type AnalysisResult } from '../contracts'
import type { AnalysisInput, DriverResult, LocalInput } from '../service'

type References = {
  agentRef: string
  image?: (input: LocalInput | AnalysisInput, ref: string) => Promise<string | undefined>
  session?: (input: LocalInput, ref: string) => Promise<ResumeTarget | undefined>
  completed?: (input: LocalInput, target: ResumeTarget) => Promise<void>
}
type Options = References & { infer: Infer; isolated?: Infer }

const nativeRef = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[^\p{C}]+$/u)
const target = z.strictObject({ threadId: nativeRef, turnId: nativeRef })

function history(turns: Exchange[]) {
  return turns.map(({ question, reply }) => ({
    question: modelQuestion(question),
    reply: modelQuestion(reply),
  }))
}

function adapter(
  options: References,
  isolated: Infer,
  formal: (input: LocalInput) => Infer,
  project?: ProjectOptions
) {
  async function analyze(input: AnalysisInput, onStage?: OnStage): Promise<AnalysisResult> {
    if (input.agentRef !== options.agentRef) {
      throw Error('隔离分析实例已变更')
    }
    const req = analysisRequest.parse(input.req)
    const payload: Parameters<Infer>[1] = { message: req.text }
    await input.validate()
    if ('history' in req && req.history) {
      payload.history = req.purpose === 'incoming' ? req.history : history(req.history)
    }
    if ('imageRef' in req && req.imageRef) {
      payload.image = screenshot.parse(await options.image?.(input, req.imageRef))
    }
    let mode: Parameters<Infer>[0] = 'work'
    switch (req.purpose) {
      case 'intent':
        mode = 'review'
        payload.message = modelQuestion(req.text)
        if (input.canQuery) {
          payload.canQuery = true
        }
        if (req.projectMode) {
          payload.projectMode = true
        }
        break
      case 'boardDraft':
        payload.snippets = []
        break
      case 'groupRead':
        payload.message = modelQuestion(req.text)
        payload.snippets = (req.snippets ?? []).map(modelQuestion)
        break
      case 'incoming':
        mode = 'incoming'
        payload.references = req.references ?? []
        payload.snippets = req.snippets ?? []
        payload.history = req.history ?? []
        break
    }
    await input.validate()
    input.signal.throwIfAborted()
    // 第 4 个参数始终留空。即使识别本机任务意图，也只启动隔离线程。
    const result =
      req.purpose === 'groupRead' && input.readTools
        ? await isolated(mode, payload, input.signal, undefined, onStage, input.readTools)
        : await isolated(mode, payload, input.signal, undefined, onStage)
    await input.validate()
    input.signal.throwIfAborted()
    return mode === 'review' ? decision.parse(result) : analysis.parse(result)
  }

  async function run(input: LocalInput): Promise<DriverResult> {
    const { ctx, req, access, signal } = input
    const info = visibleAgent(ctx, access.agent, access.allowed)
    if (
      (!project && ctx.entry === 'phone') ||
      (project && (!info.features.includes('approval') || !!req.imageRef)) ||
      info.kind !== 'codex' ||
      req.agentRef !== options.agentRef ||
      req.workspaceRef !== access.workspaceRef ||
      !canStart(info, req)
    ) {
      return { state: 'rejected' }
    }
    await input.validate()
    const payload: Parameters<Infer>[1] = { message: modelQuestion(req.text) }
    if (req.imageRef) {
      const image = screenshot.safeParse(await options.image?.(input, req.imageRef))
      if (!image.success) {
        return { state: 'rejected' }
      }
      payload.image = image.data
    }
    let resume: ResumeTarget | undefined
    if (req.sessionRef) {
      const saved = target.safeParse(await options.session?.(input, req.sessionRef))
      if (!saved.success) {
        return { state: 'rejected' }
      }
      resume = saved.data
    }
    if (project) {
      const persist = Boolean(
        info.features.includes('resume') && options.session && options.completed
      )
      const result = await runCodexProject(input, project, persist, resume)
      return 'state' in result ? result : reply(result)
    }
    // 恢复时仍由 appRunner 检查实际目录、线程和末轮。只在完整回执且授权仍有效时写绑定。
    let started: string | undefined
    let completed: ResumeTarget | undefined
    const task: LocalTask = {
      root: access.root,
      device: ctx.principal,
      resume,
      started(id) {
        signal.throwIfAborted()
        if (started || (resume && resume.threadId !== id)) {
          throw Error('Codex 线程已变更')
        }
        started = nativeRef.parse(id)
      },
      completed(result) {
        signal.throwIfAborted()
        if (!started || started !== result.threadId || completed) {
          throw Error('Codex 末轮回执不匹配')
        }
        completed = target.parse(result)
      },
    }
    await input.validate()
    signal.throwIfAborted()
    const result = analysis.parse(await formal(input)('work', payload, signal, task))
    await input.validate()
    signal.throwIfAborted()
    if (started && !completed) {
      return { state: 'unknown' }
    }
    if (completed) {
      await options.completed?.(input, completed)
    }
    return reply(result)
  }
  function reply(result: z.infer<typeof analysis>): DriverResult {
    const text = result.summary.trim()
    if (result.outcome === 'blocked' || !text) {
      return { state: 'completed', answer: { outcome: 'manual', text: 'Codex 建议人工跟进。' } }
    }
    if (result.outcome === 'clarify' || needsInput(text)) {
      const question = replyBody(text).trim()
      if (!question || question.length > 800 || unsafeReply(question)) {
        return { state: 'completed', answer: { outcome: 'manual', text: '请人工核对补充问题。' } }
      }
      return { state: 'inputRequired', answer: { outcome: 'clarify', text: question } }
    }
    return {
      state: 'completed',
      answer: { outcome: 'answer', text: modelQuestion(result.summary) },
    }
  }
  return { analyze, run }
}

/** 复用已按实例装配的正式/隔离执行器。手机保留原有的专用会话与审批策略。 */
export function createCodexAdapter(options: Options) {
  return adapter(options, options.isolated ?? options.infer, () => options.infer)
}

function oneTimeApproval(input: LocalInput): Approval {
  return async (method, params, task, signal) => {
    // 不能将「仅允许此次」放大为整轮授权，未接入的调用拒绝交给原生协议处理。
    if (method === 'item/permissions/requestApproval') {
      return { permissions: {}, scope: 'turn' }
    }
    const command = method === 'item/commandExecution/requestApproval'
    if (!command && method !== 'item/fileChange/requestApproval') {
      throw Error('不支持该审批类型')
    }
    if (
      task.root !== input.access.root ||
      task.device !== input.ctx.principal ||
      !visibleAgent(input.ctx, input.access.agent, input.access.allowed).features.includes(
        'approval'
      ) ||
      (params.cwd && params.cwd !== task.root) ||
      (params.grantRoot && params.grantRoot !== task.root) ||
      params.additionalPermissions ||
      params.networkApprovalContext ||
      (command && (typeof params.command !== 'string' || !params.command.trim()))
    ) {
      return { decision: 'decline' }
    }
    const detail = JSON.stringify({
      root: task.root,
      command: params.command,
      reason: params.reason,
    })
    const summary = (command ? 'Codex 请求执行命令' : 'Codex 请求修改工作区文件') + '\n' + detail
    if (
      summary.length > 8192 ||
      modelQuestion(summary) !== summary ||
      /[\u202a-\u202e\u2066-\u2069]/.test(summary)
    ) {
      return { decision: 'decline' }
    }
    await input.validate()
    signal.throwIfAborted()
    const allowed = await input.approve(summary)
    await input.validate()
    signal.throwIfAborted()
    return { decision: allowed === true ? 'accept' : 'decline' }
  }
}

/** 桌面版和独立 CLI 使用各自的可信定位器和代理。找不到原实例时不回退到系统默认程序。 */
export function createCodexProgramAdapter(
  options: References & {
    home: string
    locate: () => Promise<string>
    network: NetworkProvider
    environment?: NodeJS.ProcessEnv
    project?: boolean
  }
) {
  if (!isAbsolute(options.home) || typeof options.network !== 'function') {
    throw Error('未确认 Codex 账号或网络配置')
  }
  const locate = async () => {
    const file = await options.locate()
    if (!isAbsolute(file)) {
      throw Error('未确认 Codex 程序来源')
    }
    return file
  }
  const isolated = appRunner(options.home, locate, options.network)
  return adapter(
    options,
    isolated,
    (input) =>
      appRunner(
        options.home,
        locate,
        async () => {
          const network = await options.network()
          await input.validate()
          return network
        },
        oneTimeApproval(input),
        options.environment
      ),
    options.project === true ? { ...options, locate } : undefined
  )
}

// 独立 CLI 的文字接入只使用临时线程。沿用入站只读策略，等待子进程关闭后再确认停止。
export async function runCodexText(
  input: LocalInput,
  home: string,
  locate: () => Promise<string>,
  network: NetworkProvider,
  started?: () => void
): Promise<DriverResult> {
  if (input.req.sessionRef || input.req.imageRef) {
    return { state: 'rejected' }
  }
  let running = false
  try {
    const result = analysis.parse(
      await appRunner(home, locate, async () => {
        const env = await network()
        await input.validate()
        return env
      })('text', { message: modelQuestion(input.req.text) }, input.signal, undefined, () => {
        if (!running) {
          running = true
          started?.()
        }
      })
    )
    if (result.outcome !== 'completed') {
      return { state: 'completed', answer: { outcome: 'manual', text: 'Codex 建议人工跟进。' } }
    }
    return answer(result.summary)
  } catch {
    return { state: input.signal.aborted ? 'cancelled' : running ? 'unknown' : 'failed' }
  }
}
