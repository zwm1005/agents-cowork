import React, { useRef, useState } from 'react'
import type { Bridge, DshView } from './protocol'

type Query = Parameters<Bridge['dshBrowse']>[0]
type LocalQuery = Query extends infer Q ? (Q extends Query ? Omit<Q, 'room'> : never) : never
type Page<K> = Extract<DshView, { kind: K }>

export function DshPicker({
  room,
  workdir,
  select,
  busy,
}: {
  room: string
  workdir: string
  select: (path: string) => void
  busy: boolean
}) {
  const [projects, setProjects] = useState<Page<'projects'>>()
  const [project, setProject] = useState('')
  const [threads, setThreads] = useState<Page<'threads'>>()
  const [thread, setThread] = useState('')
  const [history, setHistory] = useState<Page<'history'>>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const scope = useRef<HTMLDetailsElement>(null)
  async function load(query: LocalQuery) {
    if (busy || loading) {
      return
    }
    setLoading(true)
    setError('')
    try {
      const result = await window.desk.dshBrowse({ ...query, room })
      if (!scope.current) {
        return
      }
      switch (result.kind) {
        case 'projects':
          setProjects(result)
          setProject(result.projects.find((p) => p.path === workdir)?.id ?? '')
          setThreads(undefined)
          setHistory(undefined)
          setThread('')
          break
        case 'select':
          select(result.path)
          scope.current.open = false
          break
        case 'threads':
          setThreads(result)
          setThread('')
          setHistory(undefined)
          break
        case 'history':
          setHistory(
            query.action === 'history' && query.cursor && history
              ? { ...result, messages: [...result.messages, ...history.messages] }
              : result
          )
          break
        case 'error':
          setError(result.message)
      }
    } catch {
      setError('无法读取本机工作区，请重新打开群设置。')
    } finally {
      setLoading(false)
    }
  }
  const disabled = busy || loading
  return (
    <details
      className="grant-info dsh-picker"
      ref={scope}
      onToggle={(e) => {
        if (e.currentTarget.open && !projects) {
          void load({ action: 'projects' })
        }
      }}
    >
      <summary>DeepSeek Harness 工作区与历史</summary>
      <p>历史仅在本机预览。选择工作区后，点「保存设置」生效。</p>
      <div className="row">
        <select
          aria-label="DeepSeek 工作区"
          value={project}
          disabled={disabled || !projects?.projects.length}
          onChange={(e) => {
            setProject(e.target.value)
            setThreads(undefined)
            setHistory(undefined)
            setThread('')
            setError('')
          }}
        >
          <option value="">
            {projects && !projects.projects.length ? '请先在 Harness 打开本机项目' : '选择工作区'}
          </option>
          {projects?.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} · {p.path}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="text"
          disabled={disabled}
          onClick={() => void load({ action: 'projects' })}
        >
          刷新
        </button>
      </div>
      {!!projects?.unavailable && <p>{projects.unavailable} 个目录不可访问，已跳过。</p>}
      {project && (
        <div className="row">
          <button
            type="button"
            disabled={disabled}
            onClick={() => void load({ action: 'select', project })}
          >
            使用此工作区
          </button>
          <button
            type="button"
            className="text"
            disabled={disabled}
            onClick={() => void load({ action: 'threads', project })}
          >
            查看历史
          </button>
        </div>
      )}
      {threads &&
        (threads.threads.length ? (
          <select
            aria-label="DeepSeek 历史会话"
            disabled={disabled}
            value={thread}
            onChange={(e) => {
              const id = e.target.value
              setThread(id)
              setHistory(undefined)
              if (id) {
                void load({ action: 'history', project, thread: id })
              }
            }}
          >
            <option value="">选择历史会话</option>
            {threads.threads.map((t) => (
              <option key={t.id} value={t.id}>
                {new Date(t.updated * 1000).toLocaleDateString()} · {t.title}
              </option>
            ))}
          </select>
        ) : (
          <p>暂无可预览的会话。</p>
        ))}
      {threads?.partial && <p>部分会话尚未写完或格式不兼容。</p>}
      {history && (
        <div className="dsh-preview">
          {history.next && (
            <button
              type="button"
              disabled={disabled}
              onClick={() =>
                void load({ action: 'history', project, thread, cursor: history.next! })
              }
            >
              查看更早记录
            </button>
          )}
          {!history.messages.length && <p>没有可显示的消息。</p>}
          {history.messages.map((m, i) => (
            <p key={i}>
              <b>{m.label}</b>
              {m.text}
            </p>
          ))}
        </div>
      )}
      {loading && <p role="status">正在核对本机安装并读取记录…</p>}
      {error && (
        <p role="alert" className="warn">
          {error}
        </p>
      )}
    </details>
  )
}
