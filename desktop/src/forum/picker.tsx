import { useMemo, useEffect, useRef, useState } from 'react'
import { Robot, Plus, Trash, X } from '@phosphor-icons/react'
import { AgentAvatar } from '../avatars'
import { Avatar } from '../group-panel'
import { CopyButton, MessageContent } from '../message-content'
import { label as localize } from '../language'
import { phases, mergePosts, type Page, type Summary } from './wire'
import type { ForumView, ForumCommand, Participant, Question, Answer } from './wire'
import './picker.css'

export const keyOf = (p: Participant) => p.device + '.' + p.ref
export function ForumPicker({
  state,
  selection,
  label,
  apply,
  close,
  edit,
  manage,
}: {
  manage: () => void
  state: ForumView
  selection: string[]
  label: (device: string) => string
  apply: (keys: string[]) => void
  close: () => void
  edit: (cmd: ForumCommand) => Promise<void>
}) {
  const el = useRef<HTMLDialogElement>(null)
  const [checked, select] = useState(selection)
  const [creating, create] = useState(false)
  const [name, setName] = useState('')
  const [about, setAbout] = useState('')
  const [custom, choose] = useState(false)
  const [busy, wait] = useState(false)
  const [error, warn] = useState('')
  useEffect(() => {
    const dialog = el.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  const current = state.agents.filter(
    (a) => checked.includes(keyOf(a)) && a.enabled && (a.device !== state.self || a.ready)
  )
  async function change(cmd: ForumCommand) {
    wait(true)
    warn('')
    try {
      await edit(cmd)
      if (cmd.op === 'add') {
        create(false)
        setName('')
        setAbout('')
        choose(false)
      }
    } catch (e) {
      warn(e instanceof Error ? e.message : '无法更新本群 Agent。')
    } finally {
      wait(false)
    }
  }
  return (
    <dialog
      className="forum-dialog"
      ref={el}
      aria-label="本群 Agent"
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) {
          close()
        }
      }}
    >
      <div className="forum-head">
        <strong>
          {creating ? <AgentAvatar name={name} /> : <Robot size={20} />}
          {creating ? '添加项目 Agent' : '本群 Agent'}
        </strong>
        <button type="button" aria-label="关闭本群 Agent" disabled={busy} onClick={close}>
          <X size={18} />
        </button>
      </div>
      {creating ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void change({
              op: 'add',
              room: state.room,
              name: name.trim(),
              about: about.trim() || undefined,
              choose: custom,
            })
          }}
        >
          <label>
            名称
            <input
              required
              maxLength={24}
              placeholder="例如：前端助手"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label>
            简介（群内可见）
            <input
              maxLength={100}
              placeholder="擅长的问题或负责的模块"
              value={about}
              onChange={(e) => setAbout(e.target.value)}
            />
          </label>
          <label className="forum-option">
            <input type="checkbox" checked={custom} onChange={(e) => choose(e.target.checked)} />
            为此 Agent 单独选择只读目录
          </label>
          <p>
            默认使用本群工作目录。仅使用本机内置 Codex
            和本群已授权的只读工具。其他群不会获得访问权。
          </p>
          {error && <p role="alert">{error}</p>}
          <div className="forum-footer">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                create(false)
                warn('')
              }}
            >
              返回
            </button>
            <button className="primary" disabled={busy || !name.trim() || state.paused}>
              {custom ? '选择目录并确认' : '核对并加入'}
            </button>
          </div>
        </form>
      ) : (
        <>
          <p>
            {state.personal
              ? state.local
                ? '个人群 · 本地模式。每个项目分别确认后执行。'
                : '个人群 · 只读分析。选择本机项目 Agent。'
              : '问题和回复对全群可见，只有勾选的 Agent 会处理。旧版客户端需升级后才能查看。'}
          </p>
          <button type="button" onClick={manage} disabled={busy}>
            从我的 Agent 添加或管理
          </button>
          {state.pending > 0 && (
            <p>
              还有 {state.pending} 份消息等待确认。成员使用支持公开问答的客户端上线后会自动补收。
            </p>
          )}
          <div className="forum-list">
            {state.agents.map((a) => {
              const own = a.device === state.self
              const key = keyOf(a)
              const mark = checked.includes(key)
              return (
                <div className="forum-member" key={key}>
                  <label>
                    <input
                      type="checkbox"
                      disabled={
                        busy ||
                        state.paused ||
                        !a.enabled ||
                        (own && !a.ready) ||
                        (!mark && current.length >= 8)
                      }
                      checked={mark}
                      onChange={() =>
                        select(mark ? checked.filter((k) => k !== key) : [...checked, key])
                      }
                    />
                    <AgentAvatar
                      name={a.name}
                      portrait={a.avatar}
                      available={!state.paused && a.enabled && !a.paused && (!own || !!a.ready)}
                    />
                    <span>
                      <b>{a.name}</b>
                      <small>
                        {own ? '本机' : label(a.device)} · {a.engine ?? 'Codex'}
                        {a.folder ? ' · ' + a.folder : ''}
                        {a.paused
                          ? ' · 全局已暂停'
                          : !a.enabled
                            ? ' · 已暂停'
                            : own && !a.ready
                              ? ' · 工具未就绪'
                              : ''}
                      </small>
                      {a.about && <small>{a.about}</small>}
                    </span>
                  </label>
                  {own && (
                    <>
                      <button
                        type="button"
                        disabled={busy || a.paused || (!a.enabled && state.paused)}
                        onClick={() => void change({ op: 'toggle', room: state.room, ref: a.ref })}
                      >
                        {a.enabled ? '暂停' : '启用'}
                      </button>
                      <button
                        type="button"
                        aria-label={'移除 ' + a.name}
                        disabled={busy}
                        onClick={() => {
                          if (window.confirm('从本群移除 ' + a.name + '？已发布的问答会保留。')) {
                            void change({ op: 'remove', room: state.room, ref: a.ref })
                          }
                        }}
                      >
                        <Trash size={16} />
                      </button>
                    </>
                  )}
                </div>
              )
            })}
            {!state.agents.length && <p>暂无可选 Agent。添加本机项目 Agent，或等待同事上线。</p>}
          </div>
          {state.paused ? (
            <p>群主已暂停执行。</p>
          ) : (
            !state.available && <p>内置 Codex 未就绪，可在「Agent 管理 → AI 工具」检查连接。</p>
          )}
          {error && <p role="alert">{error}</p>}
          <div className="forum-footer">
            <button
              type="button"
              disabled={busy || state.paused}
              onClick={() => {
                create(true)
                warn('')
              }}
            >
              <Plus size={16} />
              添加项目 Agent
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || state.paused || !current.length}
              onClick={() => apply(current.map(keyOf))}
            >
              {state.personal ? '向所选项目提问' : '公开提问'}
              {current.length ? ' · ' + current.length : ''}
            </button>
          </div>
        </>
      )}
    </dialog>
  )
}

export function useArchive(board: ForumView | undefined, filter: string) {
  const [cache, save] = useState<{ key: string; page: Page }>()
  const key = (board?.room ?? '') + '-' + filter.trim()
  const [step, next] = useState({ key, count: 0 })
  const [loading, wait] = useState(false)
  const [failed, fail] = useState(false)
  const previous = cache?.key === key ? cache.page : undefined
  const room = board?.room
  const before = previous ? previous.older : board?.older
  useEffect(() => {
    if (!room || !before || (!filter.trim() && (!step.count || step.key !== key))) {
      return
    }
    let stale = false
    const timer = setTimeout(
      async () => {
        wait(true)
        fail(false)
        try {
          let cursor: number | undefined = before
          const posts: Page['posts'] = []
          const originals: Question[] = []
          do {
            const result = await window.desk.forum({
              op: 'page',
              room,
              before: cursor,
              search: filter.trim(),
            })
            if (stale) {
              return
            }
            if (!result.page) {
              throw Error()
            }
            posts.unshift(...result.page.posts)
            originals.push(...(result.page.originals ?? []))
            cursor = result.page.older
          } while (filter.trim() && cursor && posts.length < 100)
          save((old) => {
            const prior = old?.key === key ? old.page : undefined
            return {
              key,
              page: {
                originals: mergePosts(originals, prior?.originals ?? board?.originals ?? []),
                posts: mergePosts(posts, prior?.posts ?? board?.posts ?? []),
                older: cursor,
              },
            }
          })
        } catch {
          if (!stale) {
            fail(true)
          }
        } finally {
          if (!stale) {
            wait(false)
          }
        }
      },
      filter.trim() ? 200 : 0
    )
    return () => {
      stale = true
      clearTimeout(timer)
      wait(false)
    }
  }, [key, step])
  // 加载历史后保留当时的最近一页，后续来信挤出窗口的记录仍属于已加载范围。
  const expanded = !!previous
  useEffect(() => {
    if (!expanded || !board) {
      return
    }
    save((old) =>
      old?.key !== key
        ? old
        : {
            key,
            page: {
              older: old.page.older,
              posts: mergePosts(old.page.posts, board.posts),
              originals: mergePosts(old.page.originals ?? [], board.originals ?? []),
            },
          }
    )
  }, [key, expanded, board?.older])
  const data = useMemo(
    () =>
      board && previous
        ? {
            ...board,
            originals: mergePosts(previous.originals ?? [], board.originals ?? []),
            posts: mergePosts(previous.posts, board.posts),
          }
        : board,
    [board, previous]
  )
  return {
    data,
    older: before,
    loading,
    failed,
    more: () => next((s) => ({ key, count: s.count + 1 })),
  }
}
function Elapsed({ updated, elapsed }: { updated: number; elapsed: number }) {
  const [now, tick] = useState(Date.now)
  useEffect(() => {
    const id = setInterval(() => tick(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])
  const age = Math.max(0, Math.round((now - updated) / 1000))
  return (
    <>
      {age > 35 ? '进度暂未更新 · ' : ''}
      {elapsed + age} 秒
    </>
  )
}
export function Duration({ value }: { value: Summary }) {
  return (
    <details className="forum-time">
      <summary>
        {value.name} · {localize(value.reason)} ·{' '}
        {(Object.values(value.durations).reduce((a, b) => a + b, 0) / 1000).toFixed(1)} 秒
      </summary>
      {Object.entries(value.durations).map(([key, ms]) => (
        <span key={key}>
          {localize(phases[key as keyof typeof phases])} {(ms / 1000).toFixed(1)} 秒　
        </span>
      ))}
    </details>
  )
}
export function PublicMessage({
  post,
  state,
  label,
  stop,
  reference,
}: {
  reference?: (target: string, quote: string, transfer: boolean) => void
  stop: (cmd: ForumCommand) => void
  post: Question | Answer
  state: ForumView
  label: (id: string) => string
}) {
  const q =
    post.kind === 'question'
      ? post
      : [...state.posts, ...(state.originals ?? [])].find(
          (p): p is Question =>
            p.kind === 'question' && p.id === post.question && p.by === post.sender
        )
  const bot =
    post.kind === 'answer'
      ? q?.to.find((a) => a.ref === post.ref && a.device === post.by)
      : undefined
  const mine = post.by === state.self && post.kind === 'question'
  const participant =
    post.kind === 'answer'
      ? state.agents.find((a) => a.device === post.by && a.ref === post.ref)
      : undefined
  const agentName = bot?.name ?? participant?.name ?? 'Agent'
  const author = post.by === state.self ? '我' : label(post.by)
  return (
    <article className={'forum-message' + (mine ? ' mine' : '')}>
      {post.kind === 'answer' ? (
        <AgentAvatar name={agentName} portrait={participant?.avatar} />
      ) : (
        <Avatar name={author} self={mine} />
      )}
      <div className="meta">
        <span>
          {post.kind === 'answer' ? agentName + ' · ' + author : author} ·{' '}
          {state.personal ? '个人群' : '群内公开'}
        </span>
        <time>
          {new Date(post.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
        </time>
        <CopyButton label="复制公开消息" text={post.text} />
      </div>
      <div className="bubble">
        <div className="forum-quote">
          {post.kind === 'question'
            ? post.to.map((a) => '@' + a.name + '（' + label(a.device) + '）').join(' ')
            : q && (
                <details>
                  <summary>{q.text.slice(0, 100)}</summary>
                  {q.text}
                </details>
              )}
        </div>
        <MessageContent text={post.text} />
        {post.kind === 'question' &&
          post.to.map((t) => {
            if (
              state.posts.some(
                (p) =>
                  p.kind === 'answer' &&
                  p.question === post.id &&
                  p.sender === post.by &&
                  p.by === t.device &&
                  p.ref === t.ref
              )
            ) {
              return null
            }
            const clock = state.clocks?.find(
              (x) =>
                x.question === post.id &&
                x.sender === post.by &&
                x.ref === t.ref &&
                x.by === t.device
            )
            if (!clock) {
              return null
            }
            return (
              <div className="forum-live" key={t.ref + t.device}>
                {t.name} · {localize(phases[clock.phase])} ·{' '}
                <Elapsed updated={clock.updated} elapsed={clock.elapsed} />
                {(mine || t.device === state.self) && (
                  <button
                    type="button"
                    onClick={() =>
                      stop({
                        op: 'stop',
                        room: state.room,
                        sender: post.by,
                        question: post.id,
                        ref: t.ref,
                        by: t.device,
                      })
                    }
                  >
                    停止
                  </button>
                )}
              </div>
            )
          })}
        {mine && reference && (
          <div className="forum-actions">
            <button type="button" onClick={() => reference('', post.text, true)}>
              重新指派
            </button>
          </div>
        )}
        {post.kind === 'answer' && q && bot && reference && (
          <div className="forum-actions">
            <button
              type="button"
              onClick={() =>
                reference(
                  bot.device + '.' + bot.ref,
                  '原问题：' +
                    q.text.slice(0, 500) +
                    '\n答复片段：' +
                    post.text.slice(0, 1000) +
                    '\n追问：',
                  false
                )
              }
            >
              追问
            </button>
            <button
              type="button"
              onClick={(e) => {
                const selection = window.getSelection()
                const content = e.currentTarget.parentElement?.previousElementSibling
                const snippet =
                  selection?.anchorNode &&
                  content?.contains(selection.anchorNode) &&
                  content.contains(selection.focusNode)
                    ? selection.toString().trim()
                    : ''
                reference(
                  bot.device + '.' + bot.ref,
                  '请复核以下答复片段：\n' + (snippet || post.text).slice(0, 1500) + '\n',
                  true
                )
              }}
            >
              转交复核
            </button>
          </div>
        )}
        {post.kind === 'answer' &&
          state.timings
            ?.filter(
              (s) =>
                s.question === post.question &&
                s.sender === post.sender &&
                s.ref === post.ref &&
                s.by === post.by
            )
            .map((s) => <Duration key={s.at} value={s} />)}
      </div>
    </article>
  )
}
