import { useEffect, useRef, useState } from 'react'
import { ArrowsClockwise, CaretRight, Globe, Robot, TerminalWindow, X } from '@phosphor-icons/react'
import type { PhoneAgentPage } from '../agents/phone-types'
import type { Client, Snapshot } from './client'
import './agent-panel.css'

const states = {
  queued: '排队中',
  starting: '准备运行',
  running: '执行中',
  approval: '等待确认',
  stopping: '正在请求停止',
  inputRequired: '需要补充信息',
  authRequired: '请在电脑上重新认证',
  rejected: '已拒绝',
  completed: '已完成',
  failed: '执行失败',
  cancelled: '已取消',
  unknown: '状态未知，请核对原任务，避免重复发送',
}
const running = (state: string) =>
  ['queued', 'starting', 'running', 'approval', 'stopping'].includes(state)
type Props = { client: Client; snapshot: Snapshot; occupied: boolean }

// 只在设备显式协商成功后展示新入口。旧版手机服务拒绝新操作时原有工作区照常可用。
export function PhoneAgentPanel({ client, snapshot, occupied }: Props) {
  const [page, setPage] = useState<PhoneAgentPage>()
  const [selected, setSelected] = useState('')
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState('')
  const [warning, setWarning] = useState('')
  const [last, setLast] = useState<PhoneAgentPage['last'] | null>()
  const inFlight = useRef(false)
  const mounted = useRef(true)
  const job = page?.job
  const active = !!job && (running(job.state) || !!job.canQuery)
  const item = page?.items.find((row) => row.targetId === selected)
  const mine = job?.targetId === selected ? job : undefined
  const approval = mine?.approval
  const remote = item?.target === 'remoteText'

  async function call(action: string, data: object = {}) {
    if (inFlight.current || document.hidden) {
      return
    }
    inFlight.current = true
    if (action !== 'list') {
      setBusy(true)
    }
    try {
      const next = await client.call<PhoneAgentPage>('agents', {
        action,
        protocol: 'remoteTextV1',
        epoch: action === 'list' ? undefined : page?.epoch,
        ...data,
      })
      if (!mounted.current || !next.epoch || !Array.isArray(next.items)) {
        return
      }
      const current = next.items.some((row) => row.targetId === selected)
      if (!current || next.epoch !== page?.epoch) {
        setSelected(next.job?.targetId ?? next.items[0]?.targetId ?? '')
        setDraft('')
        setLast(undefined)
      }
      if (action === 'view') {
        setLast(next.last ?? null)
      }
      if (action === 'start') {
        setDraft('')
        setLast(undefined)
      }
      setPage(next)
      if (action !== 'list') {
        setWarning('')
      }
    } catch (error) {
      if (!mounted.current) {
        return
      }
      const code = error instanceof Error ? error.message : ''
      if (code === 'busy') {
        if (action !== 'list') {
          setWarning('当前设备已有任务，请稍后再试。')
        }
      } else {
        setPage(undefined)
        setLast(undefined)
        setDraft('')
        setWarning(
          action === 'start' || action === 'decide'
            ? '提交结果尚未确认，请刷新原任务，勿重复发送。'
            : '无法读取当前授权，请在电脑上检查设备与 Agent 状态。'
        )
      }
    } finally {
      inFlight.current = false
      if (mounted.current) {
        setBusy(false)
      }
    }
  }

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    void call('list')
  }, [client, snapshot])
  useEffect(() => {
    if (!page || (!open && !active)) {
      return
    }
    const timer = setTimeout(() => void call('list'), active ? 1500 : 12000)
    return () => clearTimeout(timer)
  }, [page, open, active, selected, busy])

  if (!open && !page?.items.length) {
    return null
  }
  const supplement = !!mine?.canSupplement
  const compose = item?.mode === 'execute' && (!active || supplement)
  return (
    <>
      <button
        className="pa-open"
        onClick={() => {
          setOpen(true)
          void call('list')
        }}
      >
        <Robot weight="duotone" />
        <strong>Agent</strong>
        <span>{job ? states[job.state] : (page?.items.length ?? 0) + ' 个已授权'}</span>
        <CaretRight />
      </button>
      {open && (
        <div className="pa-panel" role="dialog" aria-modal="true" aria-label="已授权的 Agent">
          <header>
            <h2>我的 Agent</h2>
            <div className="actions">
              <button
                className="icon"
                disabled={busy}
                aria-label="刷新 Agent"
                onClick={() => void call('list')}
              >
                <ArrowsClockwise />
              </button>
              <button className="icon" aria-label="关闭 Agent" onClick={() => setOpen(false)}>
                <X />
              </button>
            </div>
          </header>
          <div className="pa-body scroll">
            {warning && <p role="alert">{warning}</p>}
            {page && !page.items.length && <p>这台设备尚未授权，请在电脑上设置手机权限。</p>}
            {!!page?.items.length && (
              <div className="pa-picker">
                {remote ? <Globe /> : <TerminalWindow />}
                <select
                  aria-label="选择 Agent"
                  value={selected}
                  disabled={busy}
                  onChange={(event) => {
                    setSelected(event.target.value)
                    setDraft('')
                    setLast(undefined)
                    setWarning('')
                  }}
                >
                  {page.items.map((row) => (
                    <option key={row.targetId} value={row.targetId}>
                      {row.label} ·{' '}
                      {row.target === 'remoteText'
                        ? '远程 A2A'
                        : row.workspaceLabel || '本机工作区'}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {item && (
              <>
                <small>
                  {remote
                    ? item.mode === 'view'
                      ? '已暂停发送 · 仅可查看或取消原任务'
                      : '远程服务 · 仅发送确认过的文字'
                    : item.mode === 'view'
                      ? '本机工作区 · 仅查看'
                      : '本机工作区 · 可执行'}
                </small>
                <p className="pa-target">{item.destination || item.workspaceLabel}</p>
                {!remote && (
                  <button
                    className="pa-history"
                    disabled={busy}
                    onClick={() => void call('view', { targetId: selected })}
                  >
                    查看本设备上次完成的答复
                  </button>
                )}
                {last === null && <small>这台设备还没有已完成的答复</small>}
                {last?.targetId === selected && (
                  <div className="pa-result">
                    <small>{new Date(last.at).toLocaleString()}</small>
                    {last.text}
                  </div>
                )}
                {!mine && active && <small>另一位 Agent 正在处理本设备的任务。</small>}
                {mine && (
                  <>
                    <p role="status">
                      {mine.busy ? '工作区正被占用，暂时无法执行' : states[mine.state]}
                    </p>
                    {mine.text && <div className="pa-result">{mine.text}</div>}
                    {approval && (
                      <section className="pa-confirm">
                        <strong>
                          {approval.action === 'outboundText'
                            ? '确认发送到远程服务'
                            : '确认本机操作'}
                        </strong>
                        {approval.action === 'outboundText' ? (
                          <>
                            <p className="pa-target">{approval.destination}</p>
                            <div className="pa-result">{approval.text}</div>
                            <small>只发送上方文字，不附加聊天历史、工作区或文件。</small>
                          </>
                        ) : (
                          <div className="pa-result">{approval.summary}</div>
                        )}
                        <div className="pa-actions">
                          {[false, true].map((allow) => (
                            <button
                              className={allow ? 'primary' : 'subtle'}
                              key={String(allow)}
                              disabled={busy || client.now() >= approval.expires}
                              onClick={() =>
                                void call('decide', {
                                  ticket: mine.ticket,
                                  approvalId: approval.approvalId,
                                  allow,
                                })
                              }
                            >
                              {allow
                                ? approval.action === 'outboundText'
                                  ? '确认发送'
                                  : '允许一次'
                                : '拒绝'}
                            </button>
                          ))}
                        </div>
                      </section>
                    )}
                    {active && !approval && (
                      <div className="pa-actions">
                        {mine.canQuery && (
                          <button
                            className="subtle"
                            disabled={busy}
                            onClick={() => void call('query', { ticket: mine.ticket })}
                          >
                            查询状态
                          </button>
                        )}
                        <button
                          className="subtle danger"
                          disabled={busy || mine.state === 'stopping'}
                          onClick={() => void call('cancel', { ticket: mine.ticket })}
                        >
                          申请取消
                        </button>
                      </div>
                    )}
                  </>
                )}
                {compose && (
                  <>
                    <textarea
                      aria-label="任务正文"
                      rows={5}
                      maxLength={4000}
                      value={draft}
                      disabled={busy || occupied}
                      placeholder={
                        supplement ? '补充所需信息' : remote ? '输入要发送的文字' : '描述本次任务'
                      }
                      onChange={(e) => setDraft(e.target.value)}
                    />
                    {occupied && <small>请先结束工作区中的当前任务。</small>}
                    {mine?.canResume && !remote && (
                      <button
                        className="subtle"
                        disabled={busy || occupied || !draft.trim()}
                        onClick={() =>
                          void call('start', {
                            text: draft,
                            targetId: selected,
                            ticket: crypto.randomUUID(),
                            resumeTicket: mine.ticket,
                          })
                        }
                      >
                        继续上次对话
                      </button>
                    )}
                    <button
                      className="primary"
                      disabled={busy || occupied || !draft.trim()}
                      onClick={() =>
                        void call('start', {
                          text: draft,
                          targetId: selected,
                          ticket: crypto.randomUUID(),
                          supplement,
                        })
                      }
                    >
                      {remote
                        ? supplement
                          ? '预览补充内容'
                          : '预览发送内容'
                        : mine?.canResume
                          ? '新建对话'
                          : '开始执行'}
                    </button>
                  </>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </>
  )
}
