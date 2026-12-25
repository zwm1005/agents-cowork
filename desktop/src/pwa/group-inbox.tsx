import { useEffect, useState, useRef } from 'react'
import type { Client } from './client'
import type { MobilePage, MobileGroup, GroupLine, PublishState } from './agent-bridge'
import { feedback } from './publish-text'

function lastRead(key: string) {
  try {
    return localStorage.getItem('cowork.read.' + key)
  } catch {
    return null
  }
}
export function GroupInbox({
  client,
  back,
  hidden,
}: {
  hidden: boolean
  client: Client
  back: () => void
}) {
  const [groups, list] = useState<MobileGroup[]>([])
  const [room, open] = useState<MobileGroup>()
  const [page, set] = useState<MobilePage>()
  const [query, search] = useState('')
  const [author, filter] = useState('')
  const [offset, move] = useState(0)
  const [kind, show] = useState('全部')
  const [selected, pick] = useState<string[]>([])
  const [mentions, remind] = useState<string[]>([])
  const [text, write] = useState('')
  const [notice, note] = useState('')
  const [busy, wait] = useState(false)
  const [refresh, reload] = useState(0)
  const generation = useRef(0)
  const active = useRef(false)
  const timer = useRef<number | undefined>(undefined)
  function visit(g?: MobileGroup) {
    if (busy) {
      return
    }
    if (text && !window.confirm('离开会丢弃当前群聊草稿，继续？')) {
      return
    }
    ++generation.current
    search('')
    filter('')
    move(0)
    set(undefined)
    open(g)
    pick([])
    remind([])
    write('')
    note('')
  }
  useEffect(() => {
    const stamp = ++generation.current
    if (hidden) {
      set(undefined)
      list([])
      return
    }
    async function sync() {
      if (document.hidden || active.current) {
        return
      }
      const request = room
        ? { action: 'history', destination: room.key, search: query, author, offset }
        : { action: 'browse', search: query }
      try {
        const data = await client.call<{ groups?: MobileGroup[]; page?: MobilePage }>(
          'announce',
          request
        )
        if (stamp !== generation.current) {
          return
        }
        if (data.groups) {
          list(data.groups.sort((a, b) => (b.latest?.at ?? 0) - (a.latest?.at ?? 0)))
        }
        if (data.page) {
          set(data.page)
          const latest = data.page.lines[0]
          if (room && !offset && !author && !query && latest) {
            try {
              localStorage.setItem('cowork.read.' + room.key, latest.at + '|' + latest.key)
            } catch {
              /* 当前浏览器不支持本机偏好 */
            }
          }
        }
      } catch (e) {
        if (stamp !== generation.current) {
          return
        }
        if (e instanceof Error && e.message === 'busy') {
          return
        }
        set(undefined)
        list([])
        note('群聊无法同步，请检查电脑和设备权限。')
      }
    }
    const first = window.setTimeout(sync, query ? 320 : 0)
    timer.current = window.setInterval(sync, room ? 7000 : 15000)
    return () => {
      ++generation.current
      window.clearTimeout(first)
      window.clearInterval(timer.current)
    }
  }, [room, client, query, author, offset, refresh, hidden])
  const agents = page?.agents.filter((a) => selected.includes(a.key)) ?? []
  const assign = selected.length > 0
  const stale =
    agents.length !== selected.length || mentions.some((n) => !page?.members.includes(n))
  const body = (mentions.length ? '[提醒 ' + mentions.join('、') + '] ' : '') + text.trim()
  async function send() {
    if (
      active.current ||
      !room ||
      !page ||
      stale ||
      !text.trim() ||
      body.length > 2400 ||
      /^[@＠]/u.test(text.trim()) ||
      (!assign && !page.postKey)
    ) {
      return
    }
    if (
      assign &&
      !window.confirm(
        '向「' +
          room.label +
          '」派单？\n' +
          (room.personal ? '仅个人群可见' : '问题和答复全群可见') +
          '\n执行：' +
          agents.map((a) => a.name + '（' + a.owner + '）').join('、') +
          '\n' +
          body
      )
    ) {
      return
    }
    active.current = true
    ++generation.current
    wait(true)
    note('')
    try {
      const result = await client.call<{ outcome?: PublishState; accepted?: true }>('announce', {
        ...(assign
          ? { action: 'dispatch', targets: selected, destination: room.key }
          : { action: 'publish', destination: page.postKey }),
        requestId: crypto.randomUUID(),
        body,
      })
      note(
        result.accepted ? '已派单' : result.outcome ? feedback[result.outcome] : '请核对发送状态'
      )
      if (result.outcome !== 'noPeers') {
        write('')
        pick([])
        remind([])
      }
      move(0)
      search('')
      filter('')
    } catch (e) {
      if (e instanceof Error && e.message === 'busy') {
        note('同步或权限状态有变化，请先核对群内记录，避免重复发送。')
      } else if (e instanceof Error && ['expired', 'denied'].includes(e.message)) {
        note('目标或权限已变化，请重新同步并核对。')
        set(undefined)
      } else {
        note('未确认送达，请先在电脑上核对，避免重复发送。')
        write('')
      }
    } finally {
      active.current = false
      wait(false)
      reload((n) => n + 1)
    }
  }
  function row(line: GroupLine) {
    return (
      <article key={line.key}>
        <small>
          {line.by} · {new Date(line.at).toLocaleString()} {line.mentioned ? ' · 提醒我' : ''}
        </small>
        <p>{line.text}</p>
      </article>
    )
  }
  return (
    <section className="phone-inbox">
      <header>
        <button disabled={busy} onClick={() => (room ? visit() : back())}>
          返回
        </button>
        <strong>{room?.label ?? '群聊'}</strong>
        <button
          disabled={busy}
          onClick={() => {
            note('')
            reload((n) => n + 1)
          }}
        >
          同步
        </button>
      </header>
      <div className="recent-tools">
        <input
          type="search"
          maxLength={100}
          placeholder={room ? '搜索群记录' : '搜索群聊或消息'}
          value={query}
          onChange={(e) => {
            search(e.target.value)
            move(0)
          }}
        />
        {room ? (
          <select
            aria-label="按发送人"
            value={author}
            onChange={(e) => {
              filter(e.target.value)
              move(0)
            }}
          >
            <option value="">所有发送人</option>
            {[
              ...new Set([
                '我',
                ...(page?.members ?? []),
                ...(page?.lines.map((l) => l.by) ?? []),
                author,
              ]),
            ]
              .filter(Boolean)
              .map((n) => (
                <option key={n}>{n}</option>
              ))}
          </select>
        ) : (
          <select aria-label="筛选群聊" value={kind} onChange={(e) => show(e.target.value)}>
            {['全部', '协作群', '个人群', '有更新', '提醒我'].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        )}
      </div>
      {notice && <small role="status">{notice}</small>}
      <div className="scroll">
        {!room &&
          groups.map((g) => {
            const last = lastRead(g.key)
            const fresh = g.latest && last !== g.latest.at + '|' + g.latest.key
            const mentioned = fresh && (g.mentionAt ?? 0) > Number(last?.split('|')[0] ?? 0)
            const preview = g.match ?? g.latest
            const type = g.personal ? '个人群' : '协作群'
            if (!['全部', type, fresh ? '有更新' : '', mentioned ? '提醒我' : ''].includes(kind)) {
              return null
            }
            return (
              <button key={g.key} className="inbox-room" onClick={() => visit(g)}>
                <strong>{g.label}</strong>
                <small>
                  {type}
                  {fresh ? (mentioned ? ' · 提醒我' : ' · 有更新') : ''}
                </small>
                <span>{preview ? preview.by + ' · ' + preview.text.slice(0, 85) : '暂无消息'}</span>
              </button>
            )
          })}
        {!room && !groups.length && <p className="empty">暂无匹配的已连接群聊</p>}
        {room && page && (
          <>
            {offset > 0 && <button onClick={() => move(Math.max(0, offset - 24))}>较新消息</button>}
            {page.active.length > 0 && <small>{page.active.join('、')} 正在处理…</small>}
            {page.lines.map(row)}
            {!page.lines.length && <p className="empty">暂无匹配消息</p>}
            {page.more && <button onClick={() => move(offset + 24)}>较早消息</button>}
          </>
        )}
      </div>
      {room && page && (
        <fieldset disabled={busy}>
          {!!page.postKey || !!page.agents.length || stale ? (
            <>
              <details>
                <summary>选择提醒成员或 Agent · {mentions.length + selected.length}</summary>
                {!assign &&
                  page.postKey &&
                  page.members.map((n) => (
                    <label key={n}>
                      <input
                        type="checkbox"
                        checked={mentions.includes(n)}
                        onChange={(e) =>
                          remind(
                            e.target.checked ? [...mentions, n] : mentions.filter((m) => m !== n)
                          )
                        }
                      />
                      {n} · 仅提醒
                    </label>
                  ))}
                {!mentions.length &&
                  page.agents.map((a) => (
                    <label key={a.key}>
                      <input
                        type="checkbox"
                        checked={selected.includes(a.key)}
                        disabled={selected.length >= 8 && !selected.includes(a.key)}
                        onChange={(e) =>
                          pick(
                            e.target.checked
                              ? [...selected, a.key]
                              : selected.filter((k) => k !== a.key)
                          )
                        }
                      />
                      {a.name} · {a.owner} · 执行
                    </label>
                  ))}
                <button
                  onClick={() => {
                    pick([])
                    remind([])
                  }}
                >
                  清除选择
                </button>
              </details>
              <small>
                {stale
                  ? '目标已变化，请重新选择'
                  : assign
                    ? '执行 · ' + agents.map((a) => a.name).join('、')
                    : mentions.length
                      ? '提醒 · ' + mentions.join('、')
                      : page.postKey
                        ? '群内公开文字，不支持私信'
                        : '请选择执行 Agent'}
              </small>
              <textarea
                aria-label="群消息或任务"
                value={text}
                onChange={(e) => write(e.target.value)}
                maxLength={2400}
                placeholder="输入文字，私信请在电脑发送"
              />
              <button
                className="primary"
                disabled={
                  stale ||
                  !text.trim() ||
                  body.length > 2400 ||
                  /^[@＠]/u.test(text.trim()) ||
                  (!assign && !page.postKey)
                }
                onClick={() => void send()}
              >
                {assign ? '核对派单' : '发群消息'}
              </button>
            </>
          ) : (
            <small>只读访问</small>
          )}
        </fieldset>
      )}
    </section>
  )
}
