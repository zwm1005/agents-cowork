// 不用关键词判定消息能不能进模型。只就地替换凭据值，保留问题、请求结构和会话间的差异。
export function modelQuestion(text: string) {
  const hidden = new Map<string, string>()
  function mask(value: string) {
    if (!hidden.has(value)) {
      hidden.set(value, '[凭据' + (hidden.size + 1) + ']')
    }
    return hidden.get(value)!
  }
  return text
    .replace(
      /-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/gi,
      mask
    )
    .replace(
      /(\b(?:set-cookie|cookie)\s*[:：=]\s*)[^'"\r\n]+/gi,
      (_, key: string) => key + mask(_.slice(key.length))
    )
    .replace(
      /((?:\b(?:mpsessid|session[-_]?id|authorization|(?:access[-_]?|refresh[-_]?|id[-_]?)?token|api[-_ ]?key|private[-_ ]?key|password|passwd|client[-_]?secret|secret)\b|密码|密钥|令牌|口令)['"]?\s*[:：=]\s*['"]?(?:(?:bearer|basic)\s+)?)([^\s'"&,;\\}]+)/gi,
      (_, prefix: string, value: string) => prefix + mask(value)
    )
    .replace(
      /(\b(?:bearer|basic)\s+)([\w.+/=~-]{6,})/gi,
      (_, prefix: string, value: string) => prefix + mask(value)
    )
    .replace(/\b(?:sk-|ghp_|github_pat_)[\w-]{10,}/gi, mask)
}
