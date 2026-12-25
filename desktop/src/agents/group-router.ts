import { runErrorHint } from '../auto-errors'
import { Activity, type Pulse } from '../tasks/activity'
import { clarificationIssue, excerpts, unsafeReply } from '../automatic'
import { clarificationPrefix, replyBody, type Exchange } from '../conversation'
import { modelQuestion } from '../question'
import { safeAutoReply, reviewNote } from '../auto-reply'
import { sourceQuery } from '../read-scope'
import { greetingReply, suggestIntent } from '../intent'
import type { History } from '../history'
import type { AutoInput, AutoResult } from '../protocol'
import type { Observation } from '../tasks/model'
import type { GroupPolicyStore } from './policy'
import type { SessionBindings } from './bindings'
import type { ExecutionContext, RunEvent, Snapshot } from './contracts'
import type { UnifiedAgentService } from './service'
import { ownerKey } from './journal'
import { scopeOf, type AgentLedger } from './ledger'
import type { A2ATextClient } from './a2a/client'

type Options = {
  policy: GroupPolicyStore
  sessions: SessionBindings
  history: History
  ledger: AgentLedger
  service: UnifiedAgentService
  client: A2ATextClient
  connected: (room: string) => boolean
  accepted: (req: AutoInput) => void
  reconnect?: (ref: string) => Promise<boolean>
}
type Turn = {
  ctx: ExecutionContext
  req: AutoInput
  completed?: { threadId: string; turnId?: string }
  history: Exchange[]
}
const manual = (note: string): AutoResult => ({ kind: 'manual', note })

// 只接受主进程已逐字段核对的原始私信。原生线程标识和远端任务号都从本机绑定读取。
export function createGroupRouter(o: Options) {
  const current = new Map<string, Turn>()
  const key = (ctx: ExecutionContext, id: string) => ownerKey(ctx) + '.' + id
  async function last(ctx: ExecutionContext, job: Promise<Snapshot>, activity: Activity) {
    const { runId } = await job
    let result: RunEvent | undefined
    for await (const event of o.service.events(ctx, runId, 0)) {
      if (event.state === 'approval') {
        activity.update('approval')
      } else if (event.state === 'running') {
        activity.update('analyzing')
      }
      result = event
    }
    return result
  }
  async function route(
    q: AutoInput,
    observe: (fact?: Observation) => void,
    emit: (pulse: Pulse) => void
  ): Promise<AutoResult> {
    const ctx = o.policy.context(q.room, q.device)
    const target = o.policy.grant(ctx)
    const id = key(ctx, q.id)
    if (!o.connected(q.room) || q.agentRevision !== ctx.grantRevision || current.has(id)) {
      return manual('授权已变化或任务正在处理')
    }
    const turn: Turn = { ctx, req: q, history: [] }
    const activity = new Activity(emit)
    current.set(id, turn)
    const check = () => {
      const message = o.history.get(q.room, q.id)
      if (
        !o.connected(q.room) ||
        !message ||
        message.cancelled ||
        message.result ||
        message.peer !== q.device ||
        message.text !== q.text
      ) {
        throw Error('原消息已变化')
      }
      o.policy.grant(ctx)
    }
    try {
      check()
      const agentRef = target.agent.agentRef
      // 仅在投递前等待同一实例的检查，绝不重试任务。
      if (o.reconnect && !(await o.reconnect(agentRef))) {
        return manual('本机助手连接未恢复，请在「Agent 管理」中测试连接。任务未发送。')
      }
      check()
      const requestId = q.id
      let parent: ReturnType<SessionBindings['byMessage']>
      let continuationRef: string | undefined
      if (target.agent.source === 'cli' && q.image) {
        return manual('当前程序只接收文字，未发送图片或正文')
      }
      if (q.replyTo) {
        if (target.mode === 'remoteText') {
          const prior = o.ledger.byOwner(ownerKey(ctx), q.replyTo)
          if (!prior?.remote || prior.agentRef !== agentRef) {
            return manual('原服务授权不匹配，请重新提问')
          }
          continuationRef = o.client.status(scopeOf(prior), prior.runId).continuationRef
          if (!continuationRef) {
            return manual('原任务没有等待补充，请发起新问题')
          }
        } else {
          parent = o.sessions.byMessage(ctx, target, q.replyTo)
          if (!parent || (target.agent.source !== 'desktop' && !parent.native)) {
            return manual('原会话无法验证，请重新提问')
          }
          let item: typeof parent | undefined = parent
          while (item && turn.history.length < 5) {
            const message = o.history.get(q.room, item.messageId)
            if (
              message?.type !== 'task' ||
              !message.result ||
              message.mine ||
              message.peer !== q.device ||
              message.cancelled ||
              message.sample
            ) {
              return manual('原消息已失效，请重新提问')
            }
            turn.history.unshift({
              question: modelQuestion(message.text).slice(0, 2000),
              reply: modelQuestion(message.result).slice(0, 2000),
            })
            item = item.parentRef ? o.sessions.lookup(ctx, target, item.parentRef) : undefined
          }
        }
      }
      if (q.image && target.agent.kind !== 'codex') {
        return manual('当前 Agent 只接收文字，未发送图片或正文')
      }
      if (target.agent.source === 'cli') {
        const agent = (await o.service.list(ctx)).find((item) => item.agentRef === agentRef)
        check()
        if (!agent) {
          return manual('当前程序授权已变化，请重新核对')
        }
        // 本机独立程序不借用桌面 Codex 做意图判断。含工具的项目任务须先有明确请求。
        if (agent.features.includes('approval')) {
          const text = q.text.trim()
          const greeting = greetingReply(text)
          if (greeting) {
            return { kind: 'result', text: greeting, outcome: 'chat' }
          }
          const intent = suggestIntent(text)
          const follow = parent?.native && /^(?:请)?继续(?:上次的任务)?[。！!]?$/u.test(text)
          if (
            !follow &&
            (intent === 'chat' ||
              intent === 'unclear' ||
              /^(?:请)?(?:取消|停止|暂停|撤销|不要|不用|无需|先别|别再|忽略|cancel\b|stop\b)/iu.test(
                text
              ))
          ) {
            return manual('未确认项目操作意图，请人工核对')
          }
        }
      }
      const read = target.mode === 'groupRead'
      const image = q.image ? { imageRef: q.id } : {}
      const history = turn.history.length ? { history: turn.history } : {}
      const remember = () => {
        check()
        if (target.mode !== 'remoteText') {
          o.sessions.bind(ctx, target, q.id, turn.completed ?? parent?.native, parent?.sessionRef)
        }
      }
      const clarify = (text: string): AutoResult => {
        const question = replyBody(text.trim()).trim()
        const issue = clarificationIssue(question)
        if (issue) {
          return manual(issue)
        }
        remember()
        observe({ outcome: 'clarify', summary: question })
        return { kind: 'result', text: clarificationPrefix + question, outcome: 'clarify' }
      }
      activity.update('starting')
      if (target.agent.kind === 'codex' && target.agent.source === 'desktop') {
        const event = await last(
          ctx,
          o.service.analyze(ctx, {
            purpose: 'intent',
            text: q.text,
            requestId,
            ...history,
            ...image,
            projectMode: !read,
          }),
          activity
        )
        if (event?.kind !== 'analysis' || !('intent' in event.result)) {
          return manual(runErrorHint(event?.errorCode) ?? '未完成隔离的意图检查')
        }
        const decision = event.result
        if (decision.intent === 'manual') {
          return manual('需要人工判断或操作')
        }
        if (decision.intent === 'chat') {
          const text = decision.chatReply.trim()
          if (
            !text ||
            text.length > 40 ||
            unsafeReply(text) ||
            /[\p{Cc}]|https?:|www\.|COWORK_/iu.test(text) ||
            /(?:不用|不必|无需|不要|别)回(?:复|我|了)|\bno reply needed\b/i.test(q.text)
          ) {
            return { kind: 'chat' }
          }
          remember()
          return { kind: 'result', text, outcome: 'chat' }
        }
        if (decision.intent === 'unclear') {
          return decision.question.trim() ? clarify(decision.question) : { kind: 'unclear' }
        }
        if (decision.intent === 'question' && read && !parent) {
          return { kind: 'question' }
        }
      }
      check()
      observe()
      o.accepted(q)
      if (read) {
        const query = sourceQuery(modelQuestion(q.text), turn.history)
        const snippets = query
          ? await excerpts(target.root, query, new AbortController().signal)
          : []
        check()
        const event = await last(
          ctx,
          o.service.analyze(ctx, {
            purpose: 'groupRead',
            requestId,
            text: q.text,
            snippets,
            ...history,
            ...image,
          }),
          activity
        )
        if (event?.kind !== 'analysis' || !('summary' in event.result)) {
          return manual(runErrorHint(event?.errorCode) ?? '只读分析未完成')
        }
        const { outcome } = event.result
        if (outcome === 'clarify') {
          return clarify(event.result.summary)
        }
        const summary = safeAutoReply(event.result.summary)
        if (!summary) {
          return manual(reviewNote)
        }
        remember()
        observe({ summary, outcome })
        return {
          kind: 'result',
          outcome,
          text: (outcome === 'completed' ? '已完成 · ' : '受阻 · ') + summary,
        }
      }
      const req =
        target.mode === 'remoteText'
          ? { target: 'remoteText' as const, requestId, agentRef, text: q.text, continuationRef }
          : {
              target: 'local' as const,
              requestId,
              agentRef,
              text: q.text,
              workspaceRef: target.workspaceRef,
              ...image,
              ...(parent?.native ? { sessionRef: parent.sessionRef } : {}),
            }
      const event = await last(ctx, o.service.run(ctx, req), activity)
      check()
      if (event?.kind !== 'result') {
        if (event?.state === 'completed') {
          return { kind: 'chat' }
        }
        return manual(
          event?.state === 'unknown'
            ? '执行状态待核实，请勿重复发送'
            : (runErrorHint(event?.errorCode) ?? '任务未执行或已停止，请人工核对')
        )
      }
      if (event.outcome === 'manual') {
        return manual('该请求需要人工核对')
      }
      if (event.outcome === 'clarify') {
        return clarify(event.text)
      }
      const body = safeAutoReply(event.text)
      if (!body) {
        return manual(reviewNote)
      }
      if (body.length > 2_000_000) {
        return manual('结果无法安全回传')
      }
      remember()
      if (event.outcome === 'chat') {
        return { kind: 'result', text: body, outcome: 'chat' }
      }
      observe({ outcome: 'completed', summary: body })
      activity.finish('replied')
      return {
        kind: 'result',
        text: '已回复 · ' + body,
        outcome: 'completed',
        threadId:
          target.agent.kind === 'codex' && target.agent.source === 'desktop'
            ? turn.completed?.threadId
            : undefined,
      }
    } finally {
      current.delete(id)
      activity.finish('stopped')
    }
  }
  return {
    async enqueue(
      q: AutoInput,
      observe: (fact?: Observation) => void,
      emit: (pulse: Pulse) => void
    ) {
      try {
        return await route(q, observe, emit)
      } catch {
        return manual('助手、目录或成员授权已变化，已停止自动执行')
      }
    },
    turn(ctx: ExecutionContext, id: string) {
      return current.get(key(ctx, id))
    },
  }
}
