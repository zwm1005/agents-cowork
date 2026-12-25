import { excerpts } from '../automatic'
import { sourceQuery } from '../read-scope'
import { withReadTools } from '../agents/read-mcp'
import type { ReadTools } from '../agents/mcp-grant'
import { AnalysisError } from '../auto-errors'
import type { WorkspaceLease } from '../agents/workspace-lock'
import type { Infer } from '../app-runner'
import type { ReadJob } from './service'
import { modelQuestion } from '../question'
import { safeAutoReply } from '../auto-reply'

// 每个收件人使用独立的只读回合，只提取已授权工作目录内与当轮问题相关的片段。
export function forumReader(infer: Infer, home: string, ready: () => Promise<boolean>) {
  return async (job: ReadJob) => {
    const { instruction, about, root, mcp, signal, validate } = job
    async function check() {
      validate()
      if (!(await ready())) {
        throw Error('请检查内置 Codex 的连接状态')
      }
      validate()
    }
    await check()
    const query = sourceQuery(instruction)
    const snippets =
      job.materials ??
      (query ? await excerpts(root, query, signal, (s) => safeAutoReply(s) === s) : [])
    const request = {
      message:
        '请给出适合全群公开的简短结论，避免泄露文件路径、私密记录和凭据。' +
        (about ? '你的职责是' + about + '。' : '') +
        '\n问题：' +
        modelQuestion(instruction),
      snippets,
    }
    const run = async (tools?: ReadTools) => {
      await check()
      const result = await infer(
        job.materials ? 'incoming' : 'work',
        request,
        signal,
        undefined,
        (phase) =>
          job.phase?.(
            phase === 'tool' || phase === 'approval' || phase === 'replying' || phase === 'starting'
              ? phase
              : 'analyzing'
          ),
        tools
      )
      await check()
      if (!('summary' in result)) {
        throw Error('答复格式不正确')
      }
      return result.summary
    }
    return mcp && !job.materials
      ? withReadTools(home, mcp, signal, async () => validate(), run, root)
      : run()
  }
}

// 只有执行端确认本轮已结束才能再次开放已投递的工作区。
export async function runPersonalCodex(job: ReadJob, lock: WorkspaceLease, localRunner: Infer) {
  const { validate, signal, about, instruction } = job
  let started = false
  let completed = false
  try {
    validate()
    signal.throwIfAborted()
    if (lock.path !== job.root) {
      throw Error('目录已变化')
    }
    const reply = await localRunner(
      'work',
      { message: (about ? about + '\n' : '') + instruction },
      signal,
      {
        device: job.name ?? '本机',
        root: lock.path,
        started() {
          validate()
          signal.throwIfAborted()
          started = true
        },
        completed() {
          completed = true
        },
      },
      (s) => job.phase?.(s === 'approval' || s === 'replying' ? s : 'analyzing')
    )
    validate()
    if (!completed || !('summary' in reply)) {
      throw new AnalysisError('format')
    }
    return reply.summary
  } finally {
    if (started && !completed) {
      lock.quarantine()
    } else {
      lock.release()
    }
  }
}
