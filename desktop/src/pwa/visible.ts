export function visible(text: string, max = 24000) {
  return (
    text
      .slice(0, max)
      .replace(
        /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi,
        '[密钥已隐藏]'
      )
      .replace(/\b(Bearer|Basic)\s+[\w./=+-]+/gi, '$1 [已隐藏]')
      .replace(
        /((?:password|passwd|secret|api[_-]?key|token|cookie|密码|密钥)["']?\s*[:=]\s*)[^\r\n]+/gi,
        '$1[已隐藏]'
      )
      .replace(/\b(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{12,}/g, '[已隐藏]') +
    (text.length > max ? '…[已截断]' : '')
  )
}

// Whitelist plain human/assistant text. Never forward tool items, logs, reasoning or raw envelopes.
export function messages(items: any[]) {
  const segments: { user: boolean; text: string }[] = []
  let remaining = 48000
  for (const item of items) {
    const user = item.type === 'userMessage'
    let text = ''
    if (user) {
      text = item.content
        .filter((i: any) => i.type === 'text')
        .map((i: any) => i.text)
        .join('\n')
    } else if (
      item.type === 'agentMessage' &&
      !item.moderation?.moderated &&
      (!item.moderation?.display || item.moderation.display.mode === 'show')
    ) {
      text = item.text
    }
    if (typeof text !== 'string' || !text.trim()) {
      continue
    }
    if (remaining <= 0 || segments.length >= 100) {
      segments.push({ user: false, text: '[本轮内容已截断，请在电脑上查看]' })
      break
    }
    const value = visible(text, Math.min(24000, remaining))
    segments.push({ user, text: value })
    remaining -= value.length
  }
  return segments
}
