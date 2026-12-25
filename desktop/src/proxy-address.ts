export const proxyAgents = ['codex', 'dsh'] as const
export type ProxyAgent = (typeof proxyAgents)[number]
export const agentNames = { codex: 'Codex', dsh: 'DeepSeek Harness' } as const

// 自动模式只保存选择，不复制检测到的地址或认证信息。
export type ProxyChoice =
  { mode: 'auto' } | { mode: 'off'; address?: string } | { mode: 'manual'; address: string }

export type ProxyInfo = {
  enabled: boolean
  address: string
  source: 'manual' | ProxyAgent | 'environment' | 'system' | 'direct' | 'unavailable'
}

export function proxyAddress(input: string): string | undefined {
  const raw = input.trim()
  if (raw.length > 512 || /[\s\p{C}]/u.test(raw)) {
    return
  }
  const value = /^\d+$/.test(raw) ? '127.0.0.1:' + raw : raw
  const match = /^(?:(https?|socks5h?|socks4):\/\/)?(\[[\da-f:]+\]|[a-z\d.-]+):(\d{1,5})\/?$/i.exec(
    value
  )
  if (!match || Number(match[3]) < 1 || Number(match[3]) > 65535) {
    return
  }
  try {
    const host = new URL('http://' + match[2]).hostname
    return (match[1]?.toLowerCase() ?? 'http') + '://' + host + ':' + Number(match[3])
  } catch {
    return
  }
}

export function agentAddress(agent: ProxyAgent, input: string) {
  const address = proxyAddress(input)
  return agent === 'dsh' && address?.startsWith('socks4:') ? undefined : address
}

export function proxyChoice(raw: unknown, agent: ProxyAgent = 'codex'): ProxyChoice {
  if (raw && typeof raw === 'object' && 'mode' in raw) {
    if (raw.mode === 'auto') {
      return { mode: 'auto' }
    }
    if (raw.mode === 'off' && !('address' in raw)) {
      return { mode: 'off' }
    }
    if (
      (raw.mode === 'manual' || raw.mode === 'off') &&
      'address' in raw &&
      typeof raw.address === 'string'
    ) {
      const address = agentAddress(agent, raw.address)
      if (address) {
        return { mode: raw.mode, address }
      }
    }
  }
  throw Error('代理地址无效')
}
