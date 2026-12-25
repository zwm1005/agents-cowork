import { useRef, useState } from 'react'
import { CaretRight, ChatsCircle, X } from '@phosphor-icons/react'
import type { Client } from './client'
import type { PublishState } from './agent-bridge'

export const feedback: Record<PublishState, string> = {
  published: '已发给在线成员。',
  some: '部分成员已收到，请勿重复发送。',
  noPeers: '没有可接收消息的在线成员，文字已保留。',
  uncertain: '发送状态未确认，请先在电脑上核对。',
}
export function PublishText({ client }: { client: Client }) {
  const [open, show] = useState(false)
  const [busy, wait] = useState(false)
  const [choices, setChoices] = useState<{ key: string; label: string }[]>([])
  const [target, pick] = useState('')
  const [info, notify] = useState('')
  const [drafts, edit] = useState<Record<string, string>>({})
  const locked = useRef(false)
  const text = drafts[target] ?? ''
  const at = /^[@＠]/u.test(text.trimStart())
  async function request(send: boolean) {
    if (locked.current || (send && (!target || !text.trim() || at))) {
      return
    }
    locked.current = true
    wait(true)
    notify('')
    show(true)
    try {
      if (!send) {
        pick('')
        setChoices([])
        const data = await client.call<{ choices: typeof choices }>('announce', {
          action: 'destinations',
        })
        setChoices(data.choices)
        if (!data.choices.length) {
          notify('电脑上暂无已连接的协作群。')
        }
        return
      }
      const { outcome } = await client.call<{ outcome: PublishState }>('announce', {
        action: 'publish',
        destination: target,
        body: text.trim(),
        requestId: crypto.randomUUID(),
      })
      notify(feedback[outcome])
      if (outcome !== 'noPeers') {
        edit((old) => ({ ...old, [target]: '' }))
      }
    } catch (error) {
      const denied =
        error instanceof Error && ['denied', 'unlinked', 'expired'].includes(error.message)
      if (denied) {
        edit({})
        setChoices([])
        pick('')
      } else if (send) {
        edit((old) => ({ ...old, [target]: '' }))
      }
      notify(
        denied
          ? '权限或群聊已变更，请重新同步。'
          : send
            ? feedback.uncertain
            : '获取群聊失败，请检查电脑连接。'
      )
    } finally {
      wait(false)
      locked.current = false
    }
  }
  return (
    <>
      <button className="pa-open" onClick={() => void request(false)}>
        <ChatsCircle weight="duotone" />
        <strong>发群消息</strong>
        <span>仅发送文字</span>
        <CaretRight />
      </button>
      {open && (
        <div role="dialog" aria-modal="true" aria-label="发群消息" className="pa-panel">
          <header>
            <h2>发群消息</h2>
            <button
              className="icon"
              aria-label="关闭群消息"
              disabled={busy}
              onClick={() => show(false)}
            >
              <X />
            </button>
          </header>
          <div className="pa-body scroll pa-broadcast">
            <label className="pa-picker">
              <select
                aria-label="选择协作群"
                disabled={busy}
                value={target}
                onChange={(e) => {
                  pick(e.target.value)
                  notify('')
                }}
              >
                <option value="">选择协作群</option>
                {choices.map((c) => (
                  <option key={c.key} value={c.key}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            {target && (
              <>
                <small>向本群所有在线成员发送。不会派单或启动 Agent。</small>
                <textarea
                  aria-label="群消息正文"
                  placeholder="输入要公开发送的文字"
                  value={text}
                  maxLength={2400}
                  disabled={busy}
                  onChange={(e) => {
                    edit({ ...drafts, [target]: e.target.value })
                    notify('')
                  }}
                />
                <small>
                  {at ? '手机群发不支持 @ 私信，请删除开头的 @。' : text.length + ' / 2400'}
                </small>
                <button
                  className="pa-publish"
                  disabled={busy || !text.trim() || at}
                  onClick={() => void request(true)}
                >
                  发送到群聊
                </button>
              </>
            )}
            <p role="status">{busy ? '正在连接电脑…' : info}</p>
          </div>
        </div>
      )}
    </>
  )
}
