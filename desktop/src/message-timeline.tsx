import { memo } from 'react'
import { Check, Checks, ArrowBendUpLeft } from '@phosphor-icons/react'
import type { Item } from './protocol'
import { CopyButton, MessageContent } from './message-content'
import { needsInput, replyBody } from './conversation'

const clock = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

type Entry = {
  publicPost?: import('./forum/wire').Question | import('./forum/wire').Answer
  item: Item
  at: number
  reply: boolean
  mine: boolean
  key: string
}

// 仅投影显示顺序。任务、回执、重试仍共用原来的消息 ID。
export function timeline(items: Item[], forum?: import('./forum/wire').ForumView): Entry[] {
  // 仅在视图中按时间合并。公开记录不会进入私信箱、任务中心或私信续聊。
  const rows: Entry[] = (forum?.posts ?? []).map((post) => ({
    publicPost: post,
    item: {
      type: 'chat',
      project: 'public',
      id: post.id,
      at: post.at,
      mine: post.by === forum?.self,
      text: post.text,
    },
    at: post.at,
    mine: post.by === forum?.self,
    reply: false,
    key: 'public-' + post.by + post.id,
  }))
  for (const item of items) {
    rows.push({ item, at: item.at, reply: false, mine: item.mine, key: 'message-' + item.id })
    if (item.result) {
      rows.push({
        item,
        at: item.resultAt ?? item.at,
        reply: true,
        mine: !item.mine,
        key: 'reply-' + item.id,
      })
    }
  }
  if (forum?.personal) {
    const starts = new Map(
      forum.posts.flatMap((p) => (p.kind === 'question' ? [[p.by + p.id, p.at] as const] : []))
    )
    const start = (row: Entry) => {
      const p = row.publicPost
      return p?.kind === 'answer' ? (starts.get(p.sender + p.question) ?? row.at) : row.at
    }
    return rows.sort((a, b) => start(a) - start(b) || a.at - b.at)
  }
  return rows.sort((a, b) => a.at - b.at)
}

export const MessageMeta = memo(function MessageMeta({
  row,
  group,
  publicTask,
  jump,
}: {
  jump: (key: string) => void
  row: Entry
  group: boolean
  publicTask?: boolean
}) {
  const { item: m, mine, at, reply } = row
  const viaCodex = reply ? m.automation === 'ready' || m.automation === 'sent' : m.viaCodex
  const date = new Date(at)
  return (
    <div className="meta">
      <span>
        {mine
          ? m.fromMobile
            ? '我 · 手机'
            : viaCodex
              ? reply
                ? '我的 Agent'
                : '我 · Codex'
              : '我'
          : m.peerName || '对方'}
        {mine && m.peerName ? ' → @' + m.peerName : ''}
        {publicTask ? ' · 群内公开任务' : !mine && group && m.type === 'task' ? ' · 私信' : ''}
      </span>
      <time dateTime={date.toISOString()} title={date.toLocaleString('zh-CN')}>
        {date.toDateString() === new Date().toDateString()
          ? ''
          : date.toLocaleDateString('zh-CN') + ' '}
        {clock.format(at)}
      </time>
      {mine &&
        !(group && m.type === 'chat') &&
        ((reply ? m.reported : m.ack) ? <Checks color="currentColor" /> : <Check />)}
      <CopyButton
        label={reply ? '复制回复' : '复制消息'}
        text={reply ? replyBody(m.result!) : m.text}
      />
      {!reply && m.result && (
        <button type="button" className="jump-reply" onClick={() => jump('reply-' + m.id)}>
          查看回复
        </button>
      )}
    </div>
  )
})

export const ReplyCard = memo(function ReplyCard({
  item: m,
  jump,
  followed,
}: {
  item: Item
  jump: (key: string) => void
  followed: boolean
}) {
  const automatic = m.automation === 'sent' || m.automation === 'ready'
  const ask = needsInput(m.result)
  return (
    <div className={'reply' + (ask && !followed ? ' clarification' : '')}>
      <button
        className="reply-origin"
        type="button"
        title="跳转到原消息"
        onClick={() => jump('message-' + m.id)}
      >
        <ArrowBendUpLeft size={15} />
        <b>
          {ask
            ? followed
              ? '已补充'
              : m.mine
                ? '待你补充'
                : '等待对方补充'
            : automatic && m.intent !== 'chat'
              ? '自动处理结果'
              : m.accepted || (m.type === 'task' && m.sample)
                ? '处理结果'
                : '回复'}
        </b>
        <time>{clock.format(m.at)}</time>
        <span>{m.text.slice(0, 110).replace(/\s+/g, ' ')}</span>
      </button>
      <MessageContent text={replyBody(m.result!)} reply />
      {!m.mine && m.autoNote && <small>{m.autoNote}</small>}
      {m.mine && m.notification && (
        <small>
          {m.notification === 'queued' ? '已向原Agent会话排入提醒' : '提醒未送达，请在此查看回复'}
        </small>
      )}
      {!m.mine && (
        <small>
          {m.cancelled
            ? '已停止补发'
            : m.reported
              ? '对方已收到'
              : m.automation === 'ready' || !m.channel
                ? '重连后将回传给原成员'
                : '等待对方确认'}
        </small>
      )}
    </div>
  )
})
