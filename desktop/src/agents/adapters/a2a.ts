import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { A2ATextClient, RemoteScope, RemoteStatus } from '../a2a/client'
import type { DriverResult, RemoteInput } from '../service'

const settings = z.strictObject({
  maxPolls: z.number().int().min(0).max(60).default(12),
  initialDelayMs: z.number().int().min(1).max(5000).default(400),
})

function result(status: RemoteStatus): DriverResult {
  if (status.state === 'submitted' || status.state === 'working') {
    return { state: 'unknown' }
  }
  if (status.state === 'completed' || status.state === 'inputRequired') {
    const text =
      status.text ??
      (status.problem === 'unsupportedContent' ? '远程服务未返回可显示的纯文本。' : undefined)
    if (text) {
      return {
        state: status.state,
        answer: {
          outcome: status.state === 'inputRequired' ? 'clarify' : 'answer',
          text,
        },
      }
    }
  }
  return { state: status.state }
}

// 只作为 UnifiedAgentService 的 remote 注入。服务已校验原始请求、完成一次性审批。
export function createA2ADriver(client: A2ATextClient, options: z.input<typeof settings> = {}) {
  const { maxPolls, initialDelayMs } = settings.parse(options)
  return async (input: RemoteInput): Promise<DriverResult> => {
    const { ownerKey, runId, requestKey, access, signal, validate, text, continuationRef } = input
    const scope: RemoteScope = {
      ownerKey,
      agentRef: access.agent.agentRef,
      identity: access.identity,
    }
    await validate()
    let current = await client.send(scope, { runId, requestKey, text, continuationRef }, signal)
    try {
      let wait = initialDelayMs
      for (let i = 0; i < maxPolls; i++) {
        if (
          !current.canQuery ||
          !['submitted', 'working', 'unknown'].includes(current.state) ||
          !access.allowed.includes('taskQuery') ||
          !access.agent.features.includes('taskQuery')
        ) {
          break
        }
        await delay(wait, undefined, { signal })
        await validate()
        current = await client.get(scope, runId, signal)
        wait = Math.min(5000, wait * 2)
      }
    } catch (error) {
      if (!signal.aborted) {
        throw error
      }
    }
    // 本地终止不是远程成功取消。取消用独立超时，connect 仍须核对原授权和服务。
    if (
      signal.aborted &&
      current.canQuery &&
      access.allowed.includes('cancel') &&
      access.agent.features.includes('cancel')
    ) {
      current = await client.cancel(scope, runId, AbortSignal.timeout(4000))
    }
    return result(current)
  }
}
