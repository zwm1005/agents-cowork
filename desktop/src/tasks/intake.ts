import rules from '../../../backend/work-rules.json'
import type { Item } from '../protocol'
import { sensitive } from '../reception'
import { suggestIntent } from '../intent'

const request = new RegExp(rules.request, 'iu')
const diagnose = new RegExp(rules.diagnose, 'iu')
const context = new RegExp(rules.context, 'iu')
const exclude = new RegExp(rules.exclude, 'iu')

// 发送前就能确定公开范围。与服务端共用一份规则，不把待分类的私信交给服务端。
export function workRequest(text: string) {
  const value = text.trim()
  return (
    (request.test(value) || diagnose.test(value) || context.test(value)) && !exclude.test(value)
  )
}

export function directRequest(text: string) {
  const value = text.trim()
  return (
    value.length <= 2400 &&
    !sensitive.test(value) &&
    !/(?:仅私发|仅私聊|不要公开|仅你可见|私下|保密|私聊|私发|(?:^|\s)curl\s|^>|[\u0000])/iu.test(
      value
    ) &&
    workRequest(value) &&
    !['chat', 'question'].includes(suggestIntent(value))
  )
}

export function designated(item: Item) {
  return (
    item.type === 'task' &&
    !!item.peer &&
    !item.sample &&
    !item.viaCodex &&
    !item.image &&
    !item.replyTo &&
    !item.cancelled &&
    directRequest(item.text)
  )
}
