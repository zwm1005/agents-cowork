import React, { useEffect, useMemo, useRef, useState } from 'react'
import { label, subscribeLanguage } from '../language'
import { X } from '@phosphor-icons/react'
import { z } from 'zod'
import { cleanID, taskID, type Bridge, type Item } from '../protocol'
import { suggestIntent } from '../intent'
import { designated, workRequest } from './intake'
import { activityLabel, mountWork, states } from '../../../backend/web/work.js'
import '../../../backend/web/work.css'
import './work-view.css'

import { phase, livePhase, type Pulse } from './activity'

const snapshot = z.object({
  phase,
  updated: z.number(),
  elapsed: z.number(),
  idle: z.number(),
})

export function AgentActivity({ status }: { status: Pulse & { updated: number } }) {
  const [, tick] = useState(0)
  const active = livePhase.safeParse(status.phase).success
  useEffect(() => {
    if (!active) {
      return
    }
    const timer = setInterval(() => tick((n) => n + 1), 5000)
    return () => clearInterval(timer)
  }, [active])
  const stale = active && Date.now() - status.updated >= 45000
  return (
    <span className={'agent-activity' + (stale ? ' stale' : '')}>
      <b>Agent</b> {activityLabel(status)}
    </span>
  )
}

const cards = z.object({
  connected: z.boolean(),
  unavailable: z.boolean().optional(),
  mode: z.string().optional(),
  direct: z.boolean().optional(),
  warning: z.string().optional(),
  pending: z.number().optional(),
  unread: z.number().optional(),
  cards: z
    .array(
      z.object({
        source: taskID,
        id: taskID,
        number: z.number(),
        state: z.string(),
        unread: z.number(),
        runs: z.array(z.object({ state: z.string(), activity: snapshot.optional() })),
      })
    )
    .optional(),
})
type Snapshot = z.infer<typeof cards>
export function useWork(desk: Bridge, room: string | undefined, items: Item[]) {
  const [state, setState] = useState<{ room: string; data: Snapshot }>()
  const [error, setError] = useState('')
  const [panel, setPanel] = useState<{ room?: string; id: string }>()
  const [reload, setReload] = useState(0)
  const body = useRef<HTMLDivElement>(null)
  const drafts = useRef(new Map<string, Map<string, string>>())
  const running = useRef(new Map<string, Set<string>>())
  const { sources, directSources } = useMemo(() => {
    const recent = items
      .slice(-240)
      .filter((m) => m.type === 'chat' || (m.mine ? !!m.workShare : designated(m)))
      .slice(-120)
    return {
      sources: recent
        .filter((m) => m.type === 'chat')
        .map((m) => m.id)
        .join(','),
      directSources: recent
        .filter((m) => m.type === 'task')
        .map((m) => m.id)
        .join(','),
    }
  }, [items])
  const data = state?.room === room ? state?.data : undefined
  const opened = panel?.room === room && !!panel
  const connected = !!data?.connected
  const warning = data?.unavailable ? '' : error
  const refresh = () => setReload((v) => v + 1)
  const close = () => {
    setPanel(undefined)
    refresh()
  }
  useEffect(() => {
    setPanel(undefined)
    setState(undefined)
    setError('')
  }, [room])
  useEffect(() => {
    if (!room) {
      return
    }
    let disposed = false
    let timer = 0
    const tick = async () => {
      let retry = true
      try {
        const result = cards.parse(
          await desk.groupWork(room, {
            op: 'cards',
            sources: sources ? sources.split(',') : [],
            directSources: directSources ? directSources.split(',') : [],
          })
        )
        if (!disposed) {
          setState({ room, data: result })
          setError(result.warning || '')
          retry = !result.unavailable
          if (!result.connected) {
            drafts.current.delete(room)
            running.current.delete(room)
          }
        }
      } catch {
        if (!disposed) {
          setError('任务中心离线，稍后重试')
        }
      } finally {
        if (!disposed && retry) {
          timer = window.setTimeout(tick, 7000)
        }
      }
    }
    timer = window.setTimeout(tick, 300)
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, [desk, room, sources, directSources, reload])
  useEffect(() => {
    if (!room || !opened || !body.current || !connected) {
      return
    }
    let roomDrafts = drafts.current.get(room)
    if (!roomDrafts) {
      roomDrafts = new Map<string, string>()
      drafts.current.set(room, roomDrafts)
    }
    let roomRunning = running.current.get(room)
    if (!roomRunning) {
      roomRunning = new Set<string>()
      running.current.set(room, roomRunning)
    }
    const controller = mountWork(body.current, (cmd) => desk.groupWork(room, cmd), {
      interval: 5000,
      drafts: roomDrafts,
      running: roomRunning,
      keepAnalysisOnDestroy: true,
      analyze: (id, run) => desk.groupWork(room, { op: 'analyze', id, run }),
      stop: (id) => desk.groupWork(room, { op: 'abort', id }),
    })
    void controller.show(panel.id)
    const unsubscribe = subscribeLanguage(() => controller.relabel())
    return () => {
      unsubscribe()
      controller.destroy()
    }
  }, [opened, connected, room, panel?.id, desk])
  function open(id = '') {
    setPanel({ room, id })
    if (room && !connected) {
      refresh()
    }
  }
  async function convert(item: Item) {
    if (!room) {
      return
    }
    try {
      const response = z.object({ id: taskID.optional(), queued: z.boolean().optional() }).parse(
        await desk.groupWork(
          room,
          item.type === 'task'
            ? { op: 'direct', source: item.id }
            : {
                op: 'create',
                key: cleanID(),
                source: item.id,
                text: item.text.trim(),
                auto: false,
              }
        )
      )
      if (response.id) {
        open(response.id)
      }
      refresh()
    } catch {
      setError('建单失败，请稍后重试')
    }
  }
  function card(m: Item) {
    if (!connected) {
      return null
    }
    const item = data?.cards?.find((c) => c.source === m.id)
    if (item) {
      const done = item.runs.filter((r) => r.state === 'COMPLETED').length
      return (
        <button className="work-card" type="button" onClick={() => open(item.id)}>
          <b>
            {m.type === 'task' ? '公开任务 ' : ''}#{item.number} ·{' '}
            {item.state === 'offered' && (m.progress || item.runs.some((r) => r.activity))
              ? '待人工接单'
              : states[item.state]}
          </b>
          {!!item.runs.length && (
            <span>
              {done}/{item.runs.length} 完成
            </span>
          )}
          {!!item.unread && <span>{item.unread} 条未读</span>}
          {(!m.progress || m.result) &&
            item.runs.map(
              (run, i) => run.activity && <AgentActivity key={i} status={run.activity} />
            )}
          <span>只看此任务 ›</span>
        </button>
      )
    }
    if (!m.mine) {
      return null
    }
    if (m.type === 'task') {
      if (!data?.direct || !m.workShare || !designated(m)) {
        return null
      }
      return (
        <button className="work-convert" type="button" onClick={() => void convert(m)}>
          {data.mode === 'suggest' ? '建议公开建单' : '公开建单'}并指派给 @{m.peerName}
        </button>
      )
    }
    const suggest =
      data?.mode === 'suggest' && (suggestIntent(m.text) === 'task' || workRequest(m.text))
    return (
      <button className="work-convert" type="button" onClick={() => void convert(m)}>
        {suggest ? '建议建为任务' : '转为任务'}
      </button>
    )
  }
  const status =
    warning ||
    (data?.pending
      ? data.pending + label(' 条待同步')
      : connected
        ? (
            {
              auto: label('排查自动建单'),
              suggest: label('建议建单'),
              manual: label('手动建单'),
            } as Record<string, string>
          )[data?.mode || '']
        : '')
  function center(group: string | undefined, enter: () => void) {
    if (!opened) {
      return null
    }
    return (
      <section className="work-dialog" aria-label="群任务中心">
        <div className="work-head">
          <b>任务中心</b>
          <span>{group}</span>
          <small>{status}</small>
          <button type="button" aria-label="关闭任务中心" onClick={close}>
            <X size={17} />
          </button>
        </div>
        {connected ? (
          <div ref={body} />
        ) : !room || data?.unavailable ? (
          <div className="work-connection">
            <p role="status">
              {group
                ? error || '当前群聊暂不支持任务中心。'
                : '连接群聊后，可在这里查看和跟进群任务。'}
            </p>
            {room && (
              <button type="button" onClick={refresh}>
                重新连接
              </button>
            )}
            <button type="button" onClick={enter}>
              {group ? '回到当前群' : '创建或加入群聊'}
            </button>
          </div>
        ) : (
          <div className="work-connection">
            <p role="status">{error || '正在使用入群身份连接任务中心…'}</p>
            <button type="button" onClick={refresh}>
              重新连接
            </button>
          </div>
        )}
      </section>
    )
  }
  return {
    center,
    opened,
    open,
    close,
    status,
    unread: data?.unread,
    card,
    directMode: connected && data?.direct ? data.mode : undefined,
    isPublic: (m: Item) => !!data?.cards?.some((card) => card.source === m.id),
    forget(id: string) {
      drafts.current.delete(id)
      running.current.delete(id)
    },
  }
}
