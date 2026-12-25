import { chmodSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { Analysis, Infer } from '../app-runner'
import type { OnStage } from '../tasks/activity'
import { createCodexAdapter } from './adapters/codex'
import type { AnalysisRequest, TrustedContext } from './contracts'
import { RunJournal, ownerKey } from './journal'
import { UnifiedAgentService } from './service'

export type AnalyzeOnly = (
  ctx: TrustedContext,
  req: Extract<AnalysisRequest, { purpose: 'boardDraft' | 'incoming' }>,
  signal: AbortSignal,
  valid: () => boolean,
  onStage?: OnStage
) => Promise<Analysis>

// 由桌面单实例主进程持有。每项已领取任务仅获得该轮隔离分析权。
// 入口继续负责过滤公开材料和结果、核对原任务版本；不注册写入、审批或出站驱动。
export function createReadonlyHost(file: string, infer: Infer) {
  const agentRef = 'codex.isolated'
  const adapter = createCodexAdapter({ agentRef, infer })
  let db: DatabaseSync | undefined
  let log: RunJournal | undefined
  let closed = false
  const shutdown = new AbortController()
  let pending = 0
  function closeIdle() {
    if (closed && pending === 0 && db?.isOpen) {
      db.close()
    }
  }
  function journal() {
    if (closed) {
      throw Error('隔离分析已停止')
    }
    if (!log) {
      const database = new DatabaseSync(file)
      try {
        if (file !== ':memory:') {
          chmodSync(file, 0o600)
        }
        const store = new RunJournal(database)
        store.recoverInterrupted()
        db = database
        log = store
      } catch (error) {
        database.close()
        throw error
      }
    }
    return log
  }
  const analyze: AnalyzeOnly = async (ctx, req, signal, valid, onStage) => {
    signal.throwIfAborted()
    if ((ctx.entry !== 'board' && ctx.entry !== 'a2aInbound') || !valid()) {
      throw Error('只读任务授权无效')
    }
    const identity = ownerKey(ctx)
    const service = new UnifiedAgentService({
      journal: journal(),
      drivers: {},
      authorize: async (current) =>
        !closed && !signal.aborted && valid() && ownerKey(current) === identity
          ? [
              {
                mode: 'analysis',
                agent: { agentRef, kind: 'codex', label: 'Codex', features: ['isolatedAnalysis'] },
                allowed: ['isolatedAnalysis'],
                identity,
                purposes: [req.purpose],
              },
            ]
          : [],
      isolated: (input) =>
        adapter.analyze(
          { ...input, signal: AbortSignal.any([signal, input.signal, shutdown.signal]) },
          onStage
        ),
    })
    pending++
    try {
      const run = await service.analyze(ctx, req)
      for await (const event of service.events(ctx, run.runId, 0)) {
        if (event.kind === 'analysis' && 'summary' in event.result && !closed && valid()) {
          signal.throwIfAborted()
          return event.result
        }
      }
      throw Error('没有可复用的只读结果，请核对原任务')
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      service.revoke(() => true)
      await service.drain()
      pending--
      closeIdle()
    }
  }
  return {
    analyze,
    close() {
      closed = true
      shutdown.abort()
      closeIdle()
    },
  }
}
