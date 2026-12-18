import React, { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowsClockwise, CaretRight, Copy, FolderSimple, Plugs, X } from '@phosphor-icons/react'
import type { Action, PanelState, Incoming } from './desktop'
import './view.css'

const labels = {
  SUBMITTED: '排队中',
  WORKING: '分析中',
  INPUT_REQUIRED: '待补充',
  AUTH_REQUIRED: '待授权',
  COMPLETED: '已完成',
  FAILED: '失败',
  CANCELED: '已取消',
  REJECTED: '已拒绝',
}
function stamp(value: number) {
  return new Date(value).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}
function taskState(row: Incoming) {
  return row.pending ? '正在核实停止状态' : labels[row.state]
}

export function AgentSettings() {
  const dialog = useRef<HTMLDialogElement>(null)
  const [data, setData] = useState<PanelState>()
  const [port, setPort] = useState('')
  const [origin, setOrigin] = useState('')
  const [name, setName] = useState('')
  const [days, setDays] = useState('7')
  const [tab, setTab] = useState<'service' | 'tasks'>('service')
  const [page, setPage] = useState(1)
  const [selected, select] = useState<Incoming>()
  const [revoke, setRevoke] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [open, setOpen] = useState(false)
  const [agreed, setAgreed] = useState(false)
  const seq = useRef(0)
  async function send(action: Action, silent = false) {
    const id = ++seq.current
    if (!silent) {
      setBusy(true)
      setMessage('')
    }
    try {
      const s = await window.desk.incomingAgent(action)
      if (id !== seq.current) {
        return
      }
      setData(s)
      if (action.op === 'status' && !silent) {
        setPort(String(s.port))
        setOrigin(s.publicOrigin)
      }
      if (s.error) {
        setMessage(s.error)
      } else if (!silent) {
        setMessage(s.note ?? '')
        if (action.op === 'issue') {
          setName('')
        }
        if (action.op === 'choose' || action.op === 'stop') {
          setAgreed(false)
        }
        setRevoke('')
      }
    } catch {
      setMessage('无法读取服务状态，请重新打开设置。')
    } finally {
      if (!silent) {
        setBusy(false)
      }
    }
  }
  function refresh(quiet = false) {
    return send(
      tab === 'service'
        ? { op: 'status' }
        : selected
          ? { op: 'detail', caller: selected.caller, id: selected.id }
          : { op: 'tasks', page },
      quiet
    )
  }
  useEffect(() => {
    if (!open || busy) {
      return
    }
    const timer = window.setInterval(() => void refresh(true), 3000)
    return () => window.clearInterval(timer)
  }, [open, busy, tab, selected, page])
  const running = !!data?.running
  const url =
    (data?.publicOrigin || 'http://127.0.0.1:' + data?.port) + '/.well-known/agent-card.json'
  const detail = data?.detail
  function tasks(next = 1) {
    setPage(next)
    setTab('tasks')
    select(undefined)
    void send({ op: 'tasks', page: next })
  }
  return (
    <>
      <button
        type="button"
        className="agent-entry"
        onClick={() => {
          dialog.current?.showModal()
          setOpen(true)
          setTab('service')
          setName('')
          setRevoke('')
          setAgreed(false)
          void send({ op: 'status' })
        }}
      >
        <Plugs size={19} /> A2A 只读服务 <span>{running ? '运行中' : '管理'}</span>
        <CaretRight />
      </button>
      {createPortal(
        <dialog
          ref={dialog}
          className="agent-dialog"
          aria-label="A2A 只读服务"
          onClose={() => setOpen(false)}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <div className="row agent-title">
            <h2>A2A 只读服务</h2>
            <span className={running ? 'agent-active' : ''}>{running ? '运行中' : '已关闭'}</span>
            <button aria-label="关闭服务设置" type="button" onClick={() => dialog.current?.close()}>
              <X size={18} />
            </button>
          </div>
          <div className="row agent-tabs">
            <button
              type="button"
              disabled={busy}
              aria-pressed={tab === 'service'}
              onClick={() => {
                setTab('service')
                void send({ op: 'status' })
              }}
            >
              服务与授权
            </button>
            <button
              type="button"
              disabled={busy}
              aria-pressed={tab === 'tasks'}
              onClick={() => tasks()}
            >
              收到的 Agent 任务
            </button>
            {tab === 'tasks' && (
              <button
                aria-label="刷新任务"
                type="button"
                disabled={busy}
                onClick={() => void refresh()}
              >
                <ArrowsClockwise size={17} />
              </button>
            )}
          </div>
          {message && (
            <div role="status" className="agent-note">
              {message}
            </div>
          )}
          {data && tab === 'service' && (
            <>
              <section>
                <div className="row">
                  <strong>只读工作区</strong>
                  {!running && (
                    <button
                      disabled={busy}
                      type="button"
                      onClick={() => void send({ op: 'choose' })}
                    >
                      <FolderSimple size={16} />
                      {data.root ? '更换目录' : '选择目录'}
                    </button>
                  )}
                </div>
                <code>{data.root ?? '请选择不含敏感信息的独立样例目录'}</code>
                {!running ? (
                  <>
                    <div className="agent-fields">
                      <label>
                        本机端口
                        <input
                          type="number"
                          min="1024"
                          max="65535"
                          disabled={busy}
                          value={port}
                          onChange={(e) => setPort(e.target.value)}
                        />
                      </label>
                      <label>
                        HTTPS 反向代理地址（可选）
                        <input
                          placeholder="留空仅供本机使用"
                          value={origin}
                          disabled={busy}
                          onChange={(e) => setOrigin(e.target.value)}
                        />
                      </label>
                    </div>
                    <p>
                      仅监听 127.0.0.1。跨机使用需自行配置 HTTPS 反向代理。完全退出应用后服务关闭。
                    </p>
                    <label className="agent-consent">
                      <input
                        type="checkbox"
                        checked={agreed}
                        disabled={busy || !data.root}
                        onChange={(e) => setAgreed(e.target.checked)}
                      />
                      <span>
                        我同意将请求和脱敏的目录片段发送给本机配置的模型服务，并向已授权的调用者返回分析结果。
                      </span>
                    </label>
                    <button
                      type="button"
                      className="primary"
                      disabled={busy || !agreed || !data.root}
                      onClick={() =>
                        void send({ op: 'start', port: Number(port), publicOrigin: origin })
                      }
                    >
                      开启只读服务
                    </button>
                  </>
                ) : (
                  <>
                    <p>
                      仅监听 127.0.0.1:{data.port}
                      。关闭窗口后，托盘运行期间仍可接收任务。停服将中断在途任务。
                    </p>
                    <div className="row agent-buttons">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void send({ op: 'check' })}
                      >
                        监听自检
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void send({ op: 'stop' })}
                      >
                        停止服务
                      </button>
                    </div>
                    <details>
                      <summary>查看公开 Agent 卡片</summary>
                      <div className="row">
                        <code>{url}</code>
                        <button
                          type="button"
                          aria-label="复制卡片地址"
                          onClick={() =>
                            void window.desk.copy(url).then(() => setMessage('已复制卡片地址。'))
                          }
                        >
                          <Copy />
                        </button>
                      </div>
                      <pre>{data.card}</pre>
                    </details>
                  </>
                )}
              </section>
              <section>
                <strong>调用者授权</strong>
                <p>各调用者只能查看自己的任务。群聊和手机凭据在此无效。撤销后任务从本页移除。</p>
                {running && (
                  <div className="row agent-issue">
                    <input
                      placeholder="调用者名称"
                      aria-label="调用者名称"
                      maxLength={48}
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                    />
                    <select
                      aria-label="有效期"
                      value={days}
                      onChange={(e) => setDays(e.target.value)}
                    >
                      {[1, 7, 30, 90].map((n) => (
                        <option key={n} value={n}>
                          {n} 天
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="primary"
                      disabled={busy || !name.trim()}
                      onClick={() => void send({ op: 'issue', name, days: Number(days) })}
                    >
                      签发并复制令牌
                    </button>
                  </div>
                )}
                {data.callers.map((c) => (
                  <div key={c.id} className="row agent-caller">
                    <span>
                      {c.name}
                      <small>
                        {stamp(c.expires)} {c.expires <= Date.now() ? '已过期' : '到期'}
                      </small>
                    </span>
                    {revoke === c.id ? (
                      <>
                        <button type="button" onClick={() => setRevoke('')}>
                          保留
                        </button>
                        <button
                          disabled={busy}
                          type="button"
                          onClick={() => void send({ op: 'revoke', id: c.id })}
                        >
                          确认撤销
                        </button>
                      </>
                    ) : (
                      <button disabled={busy} type="button" onClick={() => setRevoke(c.id)}>
                        撤销
                      </button>
                    )}
                  </div>
                ))}
              </section>
            </>
          )}
          {data && tab === 'tasks' && (
            <section>
              <p>只读工作区 · {data.root ?? '未选择'}</p>
              {selected ? (
                <>
                  <button type="button" onClick={() => tasks(page)}>
                    返回任务列表
                  </button>
                  {detail && (
                    <>
                      <div className="row agent-caller">
                        <strong>
                          {detail.name} · {taskState(detail)}
                        </strong>
                        {running &&
                          ['SUBMITTED', 'WORKING', 'INPUT_REQUIRED', 'AUTH_REQUIRED'].includes(
                            detail.state
                          ) && (
                            <button
                              type="button"
                              disabled={busy || detail.pending}
                              onClick={() => {
                                select(undefined)
                                setPage(1)
                                void send({ op: 'cancel', caller: detail.caller, id: detail.id })
                              }}
                            >
                              取消任务
                            </button>
                          )}
                      </div>
                      <code>{detail.id}</code>
                      {detail.history?.map((m, i) => (
                        <div key={i}>
                          <small>{m.role === 'agent' ? '只读助手' : '调用者'}</small>
                          <pre>{m.text}</pre>
                        </div>
                      ))}
                      {detail.result && (
                        <>
                          <small>处理结果</small>
                          <pre>{detail.result}</pre>
                        </>
                      )}
                    </>
                  )}
                </>
              ) : (
                <>
                  {(page > 1 || data.more) && (
                    <div className="row">
                      <button
                        type="button"
                        disabled={busy || page === 1}
                        onClick={() => tasks(page - 1)}
                      >
                        上一页
                      </button>
                      <small>第 {page} 页</small>
                      <button
                        type="button"
                        disabled={busy || !data.more}
                        onClick={() => tasks(page + 1)}
                      >
                        下一页
                      </button>
                    </div>
                  )}
                  {data.tasks?.length === 0 && <p>还没有收到任务。</p>}
                  {data.tasks?.map((row) => (
                    <button
                      key={row.id}
                      type="button"
                      className="agent-task"
                      onClick={() => {
                        select(row)
                        void send({ op: 'detail', caller: row.caller, id: row.id })
                      }}
                    >
                      <span>
                        <b>{row.name}</b> · {taskState(row)}
                        <small>{stamp(row.updatedAt)}</small>
                      </span>
                      <span>{row.preview}</span>
                    </button>
                  ))}
                </>
              )}
            </section>
          )}
        </dialog>,
        document.body
      )}
    </>
  )
}
