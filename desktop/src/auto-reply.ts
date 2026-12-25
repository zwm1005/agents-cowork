import { replyBudget, type Item } from './protocol'
import { needsInput } from './conversation'

export const reviewNote = '回复含敏感信息或缺少可分享的结论，已停止自动发送，请人工核对。'

const hidden = '[已隐藏]'
const prefix = /^(?:已完成|已回复|受阻|未完成|请补充)\s*·\s*/
const field = [
  /\b(?:(?:access|refresh|id|auth|session)[-_ ]?)?token\b/,
  /\b(?:mpsessid|session[-_ ]?id|(?:proxy[-_ ])?authorization|(?:x-)?api[-_ ]?key|private[-_ ]?key|password|passwd|(?:client[-_ ]?)?secret|pin|otp)\b/,
  /密码|密钥|私钥|令牌|口令|验证码|凭据|身份证(?:号)?|手机号码?|联系电话|电子邮箱/,
]
  .map((pattern) => pattern.source)
  .join('|')
const cookie = /\b(?:set-cookie|cookie)\b/
const key = '(?:' + field + ')'
// 指定字段才识别赋值。引号内可能有空格、标点和转义符，不把“是否过期”当作凭据值。
const separator =
  /['"]?\s*(?:[:=：]|(?:是(?!否|什么|不是|如何)|为(?!何|必填|可选|空值))(?:[ \t]*[:：])?|\bis\b(?!\s+(?:expired|missing|invalid|valid|required)\b))\s*(?:(?:bearer|basic)\s+)?/
const value = /"(?:\\.|[^"\\\r\n])*(?:"|$)|'(?:\\.|[^'\\\r\n])*(?:'|$)|[^\s&,;，；。！？}]+/
const assignment = new RegExp(key + separator.source + '(?:' + value.source + ')', 'gim')
// 验证码等短数字和独立的长凭据也常用空格分隔。不要按长度拦截普通任务编号。
const standalone = new RegExp(
  key + String.raw`(?:[ \t]+\x60?[\w.+/~=-]{16,}|[ \t]*\d{4,8}(?!\d))`,
  'gi'
)
const cookieLine = new RegExp(cookie.source + separator.source + '[^\\r\\n。；]*', 'gi')

// 询问重置、失效和轮换等流程不等同于索取凭据。
const sensitiveName = '(?:' + field + '|' + cookie.source + ')'
const action =
  /提供|发给我|发来|发送|告知|告诉我|给我|贴出|粘贴|输入|附上|分享|上传|出示|补充|索要|提交|填写|转发|贴一下|交出|\b(?:give|send|share|submit|paste|provide|enter|tell)\b/
const topic =
  /[ \t]*(?:的[ \t]*)?(?:重置|策略|流程|规则|机制|过期|轮换|失效|错误|格式|校验|检查|说明|相关|验证|配置|问题|管理|有效期|权限|申请)|\s*(?:reset|expiry|expiration|policy|rotation|validation|format)\b/
const ask = new RegExp(
  '(?:' + action.source + ')[^，。！？,;!?\\n]{0,24}?' + sensitiveName + '(?!' + topic.source + ')',
  'i'
)
const disclose = new RegExp(
  sensitiveName +
    '\\s*(?:发给我|发我|给我|发来|贴出来|发一下|是多少|是什么值|贴一下|提供一下|发过来)',
  'i'
)
function asksForSecret(text: string) {
  const words = text
    .replace(prefix, '')
    // 只排除完整的否定陈述。同句中真正要求发送凭据的动作仍须检查。
    .replace(
      /(?:未曾?|没有)提供(?:任何|有效的?|登录|认证)?(?:凭据|密码|令牌|验证码|密钥|口令)(?=$|[，。；！？、\s,;.!?])/gu,
      '缺少认证信息'
    )
    .replace(
      /(?:不要|不用|无需|不必|禁止|切勿|请勿|别|不会|do not |don't |never )\s*(?:提供|发送|给我|附上|填写|粘贴|告知|索要|分享|上传|send|provide|share|paste)/gi,
      ''
    )
    .replace(
      /(?:密码|令牌|密钥|token)\s*(?:是否|有没有|能否|何时)|(?:重置|修改|更换|轮换|验证|检查|更新)\s*(?:密码|令牌|密钥|token)/gi,
      ''
    )
  return (
    ask.test(words) ||
    disclose.test(words) ||
    /\bwhat(?: is|'s) (?:your|the actual|the current) (?:api[-_ ]?key|password|token|secret|pin|otp)\b/i.test(
      words
    ) ||
    /(?:你|您|当前|实际|真实|登录)(?:的)?(?:密码|口令|验证码|令牌|密钥|token|api[-_ ]?key)\s*是什么/i.test(
      words
    )
  )
}

export function maskPrivateValues(text: string) {
  if (text.includes('@')) {
    text = text
      .replace(/\b([a-z][a-z\d+.-]{1,15}:\/\/)[^/\s@]+@/gi, '$1' + hidden + '@')
      .replace(/[\w.%+-]{1,64}@[\w.-]{1,190}\.[a-z]{2,24}\b/gi, hidden)
  }
  return text
    .replace(
      /-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/gi,
      hidden
    )
    .replace(cookieLine, hidden)
    .replace(assignment, hidden)
    .replace(standalone, hidden)
    .replace(/\b(?:Bearer|Basic)\s+[\w.+/=~-]{6,}/gi, hidden)
    .replace(/\b(?:sk-|ghp_|github_pat_)[\w-]{10,}|\beyJ[\w-]{6,}\.[\w-]+\.[\w-]+/gi, hidden)
    .replace(/(?<!\d)(?:(?:\+?86[- ]?)?1[3-9]\d{9}|\d{17}[\dX])(?!\d)/gi, hidden)
    .replace(/\[凭据\d+\]/g, hidden)
}

// 只处理协作自动回复。检查原文后再核对规范化副本，避免改写公式、代码和排版。
export function safeAutoReply(text: string): string | undefined {
  if (!text.trim() || text.length > replyBudget) {
    return
  }
  const safe = maskPrivateValues(text)
  const normalized = safe.normalize('NFKC').replace(/\p{Cf}/gu, '')
  if (
    safe.length > replyBudget ||
    (needsInput(text) && safe !== text) ||
    (normalized !== safe && maskPrivateValues(normalized) !== normalized) ||
    asksForSecret(normalized)
  ) {
    return
  }
  if (safe.includes(hidden)) {
    const remaining = safe
      .replace(prefix, '')
      .replace(/\x60{3}\w*/g, '')
      .replaceAll(hidden, '')
    if (!/[\p{L}\p{N}]/u.test(remaining)) {
      return
    }
  }
  return safe
}

// 旧版的就绪或未收回执记录也必须经过相同检查。已送达消息和人工回复不改写。
export function protectPending(item: Item): Item {
  if (
    item.mine ||
    item.type !== 'task' ||
    item.reported ||
    item.cancelled ||
    !item.result ||
    (item.automation !== 'ready' && item.automation !== 'sent')
  ) {
    return item
  }
  const result = safeAutoReply(item.result)
  if (result === item.result) {
    return item
  }
  if (!result) {
    return {
      ...item,
      result: undefined,
      resultAt: undefined,
      automation: 'manual',
      accepted: false,
      autoNote: reviewNote,
    }
  }
  return { ...item, result }
}
