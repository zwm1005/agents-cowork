import { Activity, type OnStage, type Pulse } from './tasks/activity'
import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { TaskExecutor } from './tasks/executor'
import type { Observation } from './tasks/model'
import type { Infer } from './app-runner'
import { AnalysisError } from './auto-errors'
import type { AutoInput, AutoResult, ResumeTarget } from './protocol'
import { sensitive } from './reception'
import { modelQuestion } from './question'
import { greetingReply, suggestIntent } from './intent'
import {
  clarificationPrefix,
  needsInput,
  replyBody,
  type Conversation,
  type Grant,
} from './conversation'

const privateData =
  /(?:mpsessid|access[-_]?token|session[-_]?id|authorization|cookie|api[-_]?key|private[-_]?key|password|passwd|密钥|令牌|口令|密码|bearer\s|[a-z0-9_+=/-]{32,}|[\w.-]+@[\w.-]+\.[a-z]{2,}|\b1[3-9]\d{9}\b)/i
const source = /\.(?:tsx?|jsx?|java|kt|swift|go|py|rs|c|cc|cpp|h|m|cs|vue|rb|php|scala|dart|sql)$/i
const excluded =
  /^(?:\.|node_modules$|vendor$|target$|dist$|build$|out$|release$|coverage$|generated$)|(?:secrets?|credentials?|auth[-_.]?keys?|config|passwd|password|tokens?|private[-_.]?key|\.min\.)/i

// 关键词仅用于给本机源码行评分。文件名、根目录和命令均不取自对方消息。
export async function excerpts(
  root: string,
  text: string,
  signal: AbortSignal,
  allowSource?: (body: string) => boolean
) {
  const words = [
    ...new Set(
      (text.toLowerCase().match(/[a-z][a-z0-9_]{2,63}|\p{Script=Han}{2,}/gu) ?? [])
        .flatMap((w) => {
          if (/^[a-z]/.test(w)) {
            return [w]
          }
          return Array.from({ length: w.length - 1 }, (_, i) => w.slice(i, i + 2))
        })
        .filter(
          (w) =>
            !/^(?:请帮|帮我|看下|分析|核对|一下|排查|检查|请查|代码|这个|问题|是否|原因|只读|the|and|please|why|check|test)$/.test(
              w
            )
        )
    ),
  ].slice(0, 24)
  if (!words.length) {
    return []
  }
  const dirs = [root],
    hits: { score: number; lines: string }[] = []
  let bytes = 0,
    files = 0,
    entries = 0
  const until = Date.now() + 5000
  while (dirs.length) {
    const dir = dirs.shift()!
    if ((await realpath(dir)) !== dir) {
      continue
    }
    for await (const entry of await opendir(dir)) {
      signal.throwIfAborted()
      if (++entries > 18000 || files >= 1800 || bytes > 12_000_000 || Date.now() > until) {
        dirs.length = 0
        break
      }
      if (excluded.test(entry.name) || entry.isSymbolicLink()) {
        continue
      }
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        dirs.push(path)
        continue
      }
      if (!entry.isFile() || !source.test(entry.name)) {
        continue
      }
      files++
      try {
        const stat = await lstat(path)
        if (
          !stat.isFile() ||
          stat.nlink !== 1 ||
          stat.size > 200_000 ||
          (await realpath(path)) !== path
        ) {
          continue
        }
        const fd = await open(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
        )
        let body = ''
        try {
          const now = await fd.stat()
          if (
            now.dev !== stat.dev ||
            now.ino !== stat.ino ||
            now.nlink !== 1 ||
            !now.isFile() ||
            (await realpath(path)) !== path
          ) {
            continue
          }
          const buffer = Buffer.alloc(stat.size)
          const n = (await fd.read(buffer, 0, buffer.length, 0)).bytesRead
          bytes += n
          body = buffer.toString('utf8', 0, n)
        } finally {
          await fd.close()
        }
        if (
          body.includes('\0') ||
          body.includes('PRIVATE KEY-----') ||
          (allowSource && !allowSource(body))
        ) {
          continue
        }
        const lines = body.split(/\r?\n/)
        const file = basename(path).toLowerCase()
        let best = 0,
          at = 0
        for (let i = 0; i < lines.length; i++) {
          const row = lines[i].slice(0, 420).toLowerCase()
          let score = 0
          for (const w of words) {
            if (row.includes(w)) {
              score += Math.min(10, w.length)
            }
          }
          if (score > best) {
            best = score
            at = i
          }
        }
        if (!best) {
          continue
        }
        const fragment = lines
          .slice(Math.max(0, at - 5), at + 7)
          .filter(
            (l) =>
              l.length < 400 &&
              !privateData.test(l) &&
              !sensitive.test(l) &&
              !/(?:https?|jdbc):|(?:\d{1,3}\.){3}\d{1,3}|[\x00-\x08]/i.test(l)
          )
          .join('\n')
          .trim()
          .slice(0, 1100)
        if (fragment) {
          hits.push({
            score: best + words.filter((w) => file.includes(w)).length * 2,
            lines: fragment,
          })
          hits.sort((a, b) => b.score - a.score)
          hits.splice(6)
        }
      } catch {
        if (signal.aborted) {
          signal.throwIfAborted()
        }
      }
    }
  }
  return hits.map((h) => h.lines)
}

const manual = (note: string): AutoResult => ({ kind: 'manual', note })
export function unsafeReply(text: string) {
  return (
    sensitive.test(text) ||
    privateData.test(text) ||
    /验证码|私钥|凭据|\btoken\b/i.test(text) ||
    modelQuestion(text) !== text
  )
}

export type GroupDsh = (input: {
  root: string
  fingerprint: string
  device: string
  text: string
  signal: AbortSignal
  validate: () => void
  onStage?: OnStage
}) => Promise<string>

export class Automatic {
  private queue = new TaskExecutor()
  get busy() {
    return this.queue.size > 0
  }
  constructor(
    private infer: Infer,
    private check: (q: AutoInput, reserve: boolean) => Grant,
    private accept: (q: AutoInput) => void,
    private started?: (q: AutoInput, id: string) => void,
    private conversation?: (q: AutoInput, grant: Grant) => Conversation | undefined,
    private remember?: (q: AutoInput, grant: Grant, target?: ResumeTarget) => void,
    private dsh?: GroupDsh
  ) {}
  cancel(reason: 'quit' | 'revoke' = 'revoke') {
    return this.queue.stop(reason, () => true)
  }
  cancelTask(room: string, id: string) {
    return this.queue.stop('cancel', (q) => q.room === room && q.id === id)
  }
  cancelRoom(room: string, devices?: string[]) {
    return this.queue.stop(
      devices ? 'revoke' : 'switch',
      (q) => q.room === room && (!devices || devices.includes(q.device))
    )
  }
  enqueue(
    req: AutoInput,
    observe?: (result?: Observation) => void,
    emit?: (pulse: Pulse) => void
  ): Promise<AutoResult> {
    if (this.queue.size >= 4) {
      return Promise.resolve(manual('队列已满，请人工处理'))
    }
    return this.queue
      .run(
        req,
        async (signal) => {
          const activity = new Activity(emit)
          const stop = () => activity.finish('stopped')
          signal.addEventListener('abort', stop, { once: true })
          try {
            const result = await this.process(req, signal, activity.update, observe)
            if (result.kind === 'result') {
              activity.finish(
                needsInput(result.text)
                  ? 'waiting'
                  : result.text.startsWith('受阻 · ')
                    ? 'failed'
                    : 'replied'
              )
            } else {
              activity.finish('stopped')
            }
            return result
          } finally {
            signal.removeEventListener('abort', stop)
            activity.finish('failed')
          }
        },
        () => manual('已取消自动处理')
      )
      .catch((error) => {
        return manual(
          error instanceof AnalysisError
            ? error.message
            : '本机授权或消息校验失败，请核对当前群、项目目录及授权名单。'
        )
      })
  }
  private async process(
    q: AutoInput,
    signal: AbortSignal,
    stage: OnStage,
    observe?: (result?: Observation) => void
  ): Promise<AutoResult> {
    signal.throwIfAborted()
    const grant = this.check(q, true)
    const { root, local, dshFingerprint } = grant
    const context = q.replyTo ? this.conversation?.(q, grant) : undefined
    if (q.replyTo && !context) {
      return manual('原回复没有可续接的授权记录，请人工回复。')
    }
    const validate = () => {
      signal.throwIfAborted()
      const now = this.check(q, false)
      if (now.root !== root || now.local !== local || now.dshFingerprint !== dshFingerprint) {
        throw Error('授权已变更')
      }
    }
    const resume = context?.resume
    const chat = (draft: string): AutoResult => {
      const text = draft.trim() || (!context && !q.image ? greetingReply(q.text) : '')
      if (!text || /(?:不用|不必|无需|不要|别)回(?:复|我|了)|\bno reply needed\b/i.test(q.text)) {
        return { kind: 'chat' }
      }
      if (
        text.length > 40 ||
        unsafeReply(text) ||
        /[\p{Cc}\p{Zl}\p{Zp}]|https?:|www\.|COWORK_|^(?:请补充|已回复|已完成|受阻)\s*·/iu.test(text)
      ) {
        return manual('请人工核对闲聊回复')
      }
      validate()
      this.remember?.(q, grant, resume)
      return {
        kind: 'result',
        outcome: 'chat',
        text,
        ...(resume ? { threadId: resume.threadId } : {}),
      }
    }
    const clarify = (question: string, target?: ResumeTarget): AutoResult => {
      const text = replyBody(question.trim()).trim()
      if (!text || text.length > 800 || unsafeReply(text)) {
        return manual('请人工核对需要补充的信息')
      }
      validate()
      this.remember?.(q, grant, target)
      observe?.({ outcome: 'clarify', summary: text })
      return {
        kind: 'result',
        text: clarificationPrefix + text,
        ...(target ? { threadId: target.threadId } : {}),
      }
    }
    const message = modelQuestion(q.text)
    const history = context?.turns
    // 明确指定的 DeepSeek 成员不再经过 Codex 意图分类，错误时也不改派。
    if (dshFingerprint) {
      if (!local || !this.dsh || q.image || q.text.length > 4000) {
        return manual('DeepSeek Harness 仅自动处理 4000 字以内的新文字私信，请人工跟进。')
      }
      try {
        validate()
        const answer = await this.dsh({
          root,
          fingerprint: dshFingerprint,
          device: q.device,
          text: history ? JSON.stringify({ history, message }) : message,
          signal,
          validate,
          onStage: suggestIntent(q.text) === 'chat' ? undefined : stage,
        })
        validate()
        if (answer.startsWith('COWORK_CHAT')) {
          return chat(answer.slice('COWORK_CHAT'.length).replace(/^\s*[:：]/, ''))
        }
        if (!answer || answer === 'COWORK_MANUAL') {
          return manual('DeepSeek Harness 建议人工跟进。')
        }
        if (needsInput(answer)) {
          return clarify(answer)
        }
        observe?.()
        this.accept(q)
        this.remember?.(q, grant)
        observe?.({ outcome: 'completed', summary: answer })
        return { kind: 'result', text: '已回复 · ' + answer }
      } catch {
        return manual(
          signal.aborted
            ? '已取消自动处理'
            : 'DeepSeek Harness 未完成任务，请在本机核对工作区与权限。'
        )
      }
    }
    let threadId: string | undefined
    let completed: ResumeTarget | undefined
    const supplement = needsInput(history?.at(-1)?.reply)
    const image = q.image ?? (supplement ? context?.image : undefined)
    const request = { message, ...(image ? { image } : {}) }
    const decision = await this.infer(
      'review',
      { ...request, ...(history ? { history } : {}), ...(local ? { projectMode: true } : {}) },
      signal
    )
    signal.throwIfAborted()
    if (!('intent' in decision) || decision.intent === 'manual') {
      return manual('需人工判断或操作')
    }
    if (decision.intent === 'chat') {
      return chat(decision.chatReply ?? '')
    }
    if (decision.intent === 'unclear' && decision.question?.trim()) {
      return clarify(decision.question, resume)
    }
    if (decision.intent !== 'task' && !((local || context) && decision.intent === 'question')) {
      return { kind: decision.intent }
    }
    validate()
    observe?.()
    this.accept(q)
    stage(local ? 'starting' : 'reading')
    try {
      // 已恢复的正式线程自带历史，只有在意图判断阶段提出过补充要求时需补入遗漏的对话。
      const work = {
        ...request,
        ...(history && (!resume || supplement) ? { history } : {}),
        ...(local
          ? {}
          : {
              snippets: await excerpts(
                root,
                [message, ...(history ?? []).map((t) => t.question)].join(' '),
                signal
              ),
            }),
      }
      validate()
      const result = await this.infer(
        'work',
        work,
        signal,
        local
          ? {
              root,
              device: q.device,
              resume,
              completed: (target) => {
                validate()
                completed = target
              },
              started: (id) => {
                validate()
                threadId = id
                this.started?.(q, id)
              },
            }
          : undefined,
        stage
      )
      validate()
      if (!('summary' in result)) {
        throw new AnalysisError('format')
      }
      if (result.outcome === 'clarify' || (local && needsInput(result.summary.trim()))) {
        return clarify(result.summary, completed)
      }
      if (!local || completed) {
        this.remember?.(q, grant, completed)
      }
      // 回复按纯文本回传，保留公式、代码块、路径和原始排版。
      observe?.({ outcome: result.outcome, summary: result.summary })
      const status = result.outcome === 'completed' ? (local ? '已回复' : '已完成') : '受阻'
      return {
        kind: 'result',
        text: status + ' · ' + result.summary,
        ...(threadId ? { threadId } : {}),
      }
    } catch (error) {
      if (signal.aborted) {
        return manual('已取消自动处理')
      }
      this.check(q, false)
      if (resume && !threadId) {
        return manual('无法确认原会话没有变化，已停止续接，请人工核对。')
      }
      const summary = local
        ? '本机 Codex 未完成任务，请在接收端查看会话。'
        : '只读分析未完成，请人工跟进。'
      observe?.({ outcome: 'failed', summary })
      return {
        kind: 'result',
        text: '受阻 · ' + summary,
        ...(threadId ? { threadId } : {}),
        note: error instanceof AnalysisError ? error.message : '请检查本机项目目录和文件读取权限。',
      }
    }
  }
}
