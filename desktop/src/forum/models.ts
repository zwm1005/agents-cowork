import { AnalysisError } from '../auto-errors'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { postBoundJson } from '../agents/a2a/transport'
import { remoteProxy, selectRoute, type ResolveProxy } from '../agents/a2a/proxy'
import { providers, providerIds, type Provider, type LibraryCommand } from './catalog'
import type { CloudEntry, ForumStore } from './store'

export function isProvider(key: string): key is Provider {
  return providerIds.some((p) => p === key)
}
const content = z.string().trim().min(1).max(12000)
const response = z.object({
  choices: z
    .array(z.object({ message: z.object({ content }), finish_reason: z.literal('stop') }))
    .min(1),
})
export class ModelConnections {
  constructor(
    private store: ForumStore,
    private resolveProxy?: ResolveProxy,
    private post = postBoundJson
  ) {}
  list() {
    return this.store.connections().map(({ token, ...info }) => info)
  }
  private get(id: Provider) {
    return this.store.connections().find((c) => c.provider === id)
  }
  async change(command: Extract<LibraryCommand, { provider: Provider }>) {
    const { provider, revision } = command
    const old = this.get(provider)
    if (old?.revision !== revision) {
      throw Error('请刷新配置')
    }
    const next = randomUUID()
    if (command.op === 'cloud') {
      const token = command.token ?? old?.token
      if (!token || command.model.includes(token)) {
        throw Error('请核对凭据')
      }
      this.store.saveConnection(provider, {
        provider,
        revision: next,
        enabled: old?.enabled ?? true,
        verified: false,
        token,
        model: command.model,
        proxy: remoteProxy(command.proxy),
      })
      return
    }
    if (!old) {
      throw Error('请先保存配置')
    }
    if (command.op === 'removeCloud') {
      this.store.saveConnection(provider)
    } else if (command.op === 'enableCloud') {
      this.store.saveConnection(provider, { ...old, enabled: !old.enabled, revision: next })
    } else {
      if (!old.enabled) {
        throw Error('请先启用服务')
      }
      try {
        await this.request(old, '只回复 OK。', AbortSignal.timeout(30000), () => {})
      } catch (error) {
        if (old.verified && this.get(provider)?.revision === revision) {
          this.store.saveConnection(provider, { ...old, revision: next, verified: false })
        }
        throw error
      }
      if (this.get(provider)?.revision !== revision) {
        throw Error('连接已变更')
      }
      this.store.saveConnection(provider, { ...old, revision: next, verified: true })
    }
  }
  async ask(provider: Provider, text: string, signal: AbortSignal, validate: () => void) {
    const entry = this.get(provider)
    if (!entry?.enabled || !entry.verified) {
      throw Error('服务未就绪')
    }
    return this.request(entry, text, signal, validate)
  }
  private async request(
    entry: CloudEntry,
    text: string,
    signal: AbortSignal,
    validate: () => void
  ) {
    const { provider, revision, proxy, model } = entry
    const url = providers[provider].host + '/chat/completions'
    const check = () => {
      signal.throwIfAborted()
      validate()
      const live = this.get(provider)
      if (!live?.enabled || live.revision !== revision) {
        throw Error('连接已变更')
      }
      return live.token
    }
    check()
    const route = await selectRoute(proxy, new URL(url).origin, this.resolveProxy, signal)
    const result = await this.post(
      url,
      {
        model: true,
        body: JSON.stringify({ model, stream: false, messages: [{ role: 'user', content: text }] }),
        authorize: async (send) => send(check()),
      },
      signal,
      route
    )
    if (!result.ok) {
      throw new AnalysisError(
        result.status === 429 ? 'quota' : result.status === 401 ? 'login' : 'network'
      )
    }
    const reply = response
      .parse(await result.json())
      .choices[0].message.content.replace(/<think>[\s\S]*?<\/think>/gi, '')
      .trim()
    if (!reply || reply.includes(check()) || /<\/?think>/i.test(reply)) {
      throw Error('内容不可用')
    }
    return reply
  }
}
