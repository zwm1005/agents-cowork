import type { ResumeTarget } from './protocol'

// 保持 result / replyTo 信封不变，旧端也能读到提问并点「继续追问」。
// 前缀只影响展示。是否可以续接由主进程核对本机历史和授权决定。
export const clarificationPrefix = '请补充 · '
export const chatInstructions =
  '单独的“测试”“在吗”、打招呼、道谢和日常闲聊，顺着对方的语气自然回一句，尽量在 20 字内。比如“测试”可以回“收到啦，能看到～”，“谢谢”可以回“不客气！”。不要加称呼、签名、任务状态或客服套话，不代表本人承诺、表态或描述本人行程，不复述隐私。纯通知、撤销或明确说不用回复时保持安静。包含具体请求或是在补充任务信息时按原问题处理。'
export function needsInput(text?: string) {
  return !!text?.startsWith(clarificationPrefix)
}
export function replyBody(text: string) {
  return needsInput(text) ? text.slice(clarificationPrefix.length) : text
}
// 判断意图时就可提问，不把这类来信标成已接单。处理中提问则保留原接单记录。
export function resultState(text: string, outcome?: import('./tasks/model').Outcome | 'chat') {
  if (outcome === 'chat') {
    return { intent: 'chat' as const, accepted: false }
  }
  return (outcome ? outcome === 'clarify' : needsInput(text))
    ? { intent: 'unclear' as const }
    : { intent: 'task' as const, accepted: true }
}
export type Grant = {
  revision?: number
  personal?: boolean
  mcp?: import('./agents/mcp-grant').McpGrant
  root: string
  local: boolean
  dshFingerprint?: string
}
export type Exchange = { question: string; reply: string }
export type Conversation = {
  turns: Exchange[]
  image?: string
  resume?: ResumeTarget
}
