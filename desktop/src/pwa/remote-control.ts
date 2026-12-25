import { useEffect, useRef, useState } from 'react'
import type { Client, Thread } from './client'
import type { RemoteJob, RemoteState } from './remote-types'

const failures: Record<string, string> = {
  scope: '工作区的访问权限已变更。请在电脑上核对授权。',
  denied: '此设备没有该工作区的执行权限。请在电脑的「手机配对」中核对授权。',
  busy: '电脑正在处理其他请求，请稍后重试。',
  thread_busy: '消息未发送。另一端的 Codex 正占用这条会话，解除占用后可重试。',
  thread_active: '消息未发送。这条会话有任务正在执行，请等本轮结束后重试。',
  delivery_unknown: '无法确认消息是否已送达。请先查看最新会话和执行结果，不要直接重发。',
  fork_changed: '原会话的进度已变化或暂不支持分支，请刷新原会话后核对。',
  conflict: '会话或授权已变化，请刷新后核对最新状态。',
  expired: '审批已过期，请查看最新任务进度。',
  steer_closed: '当前任务已结束或需要审批，引导未发送。请核对任务状态。',
  missing: '会话已移动、归档或尚未同步，请刷新后重试。',
  unavailable: '暂时无法连接助手，请在电脑上检查相应助手的登录状态。',
  unsafe: '此操作超出远程执行权限，请在电脑上处理。',
  timeout: '任务已超时，请检查执行结果后再试。',
  interrupted: '任务已中断。请在电脑上核对进度。',
  unsupported: '当前助手暂不支持此操作，请在电脑上继续。',
  failed: '任务未完成，请在电脑上查看详情。',
  invalid: '无法验证请求，请核对时间并刷新页面。',
}
export function remoteError(
  code?: string,
  provider?: RemoteJob['provider'],
  busyReason?: RemoteJob['busyReason']
) {
  if (provider !== 'dsh' && code === 'thread_busy') {
    if (busyReason === 'no_connection') {
      return '消息未发送。原会话被占用，未找到可接入的 Codex 共享连接。请在电脑端释放会话后重试。'
    }
    if (busyReason === 'not_loaded') {
      return '消息未发送。共享服务没有打开这条会话。请在占用它的电脑端释放会话后重试。'
    }
    if (busyReason === 'unsupported') {
      return '消息未发送。当前平台无法接入桌面独占的会话，请在电脑端释放会话后重试。'
    }
  }
  if (provider === 'dsh') {
    if (code === 'conflict') {
      return 'DeepSeek 会话正被占用或无法恢复。请在电脑上关闭该会话后重试。'
    }
    if (code === 'unsafe') {
      return '此会话的权限不适合远程执行。请新建会话，或在电脑上继续。'
    }
    if (code === 'failed') {
      return 'DeepSeek 未完成任务，请在电脑上检查模型、API 密钥和网络。'
    }
  }
  return code && Object.hasOwn(failures, code) ? failures[code] : failures.failed
}
export function isActive(job?: RemoteJob) {
  return job?.state === 'starting' || job?.state === 'running' || job?.state === 'approval'
}

// 仅对确认没有开始新轮次的 Codex 续聊提供重试，不能重放执行结果未知的任务。
export function isThreadBlocked(job?: RemoteJob) {
  return (
    job?.state === 'failed' &&
    job.provider !== 'dsh' &&
    !!job.thread &&
    !job.turn &&
    (job.error === 'thread_busy' || job.error === 'thread_active')
  )
}

type Target = Pick<Thread, 'id' | 'project'> & { watch?: string }
type Submission = {
  id: string
  epoch: string
  project: string
  thread?: string
  forkFromJob?: string
  queueFromJob?: string
  text: string
}
type Guidance = { id: string; epoch: string; turn: string; requestId: string; text: string }
type Operation = 'activity' | 'submit' | 'steer' | 'answer' | 'stop'

// 新会话在电脑返回正式会话 ID 前先用任务 ID 保存跟进草稿，避免与另一个新会话混用。
function draftKey({ project, id, watch }: Target, job?: RemoteJob) {
  const current = job && job.id === watch && job.project === project ? job : undefined
  return project + ':' + (id || (current ? current.thread || '@' + current.id : ''))
}
const uniqueId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (v) =>
    v.toString(16).padStart(2, '0')
  ).join('')

// 只保留内存草稿，切换会话互不覆盖。任务恢复依靠当前配对设备在电脑上的记录。
export function useRemote(
  client: Client | undefined,
  hidden: boolean,
  fail: (error: unknown) => void
) {
  const [state, setState] = useState<RemoteState>()
  const [pending, setPending] = useState<Exclude<Operation, 'activity'>>()
  const [notice, setNotice] = useState('')
  const [disconnected, setDisconnected] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [original, setOriginal] = useState<Submission>()
  const inFlight = useRef<Operation | undefined>(undefined)
  const revision = useRef(0)
  const activeEpoch = useRef('')
  const submitted = useRef<Submission | undefined>(undefined)
  const guidance = useRef<Guidance | undefined>(undefined)
  const restored = useRef<string>('')

  function reset() {
    revision.current++
    activeEpoch.current = ''
    inFlight.current = undefined
    submitted.current = undefined
    guidance.current = undefined
    restored.current = ''
    setPending(undefined)
    setState(undefined)
    setDisconnected(false)
    setNotice('')
    setDrafts({})
    setOriginal(undefined)
  }
  function setDraft(target: Target, text: string) {
    const key = draftKey(target, state?.job)
    setDrafts((old) => ({ ...old, [key]: text }))
  }
  function readOnly() {
    activeEpoch.current = ''
    submitted.current = undefined
    guidance.current = undefined
    restored.current = ''
    setState(undefined)
    setOriginal(undefined)
    setDisconnected(false)
  }
  function apply(next: RemoteState) {
    if (next.readable) {
      const readable = new Set(next.readable)
      setDrafts((old) => {
        const keep = Object.entries(old).filter(([key]) => readable.has(key.split(':', 1)[0]))
        return keep.length === Object.keys(old).length ? old : Object.fromEntries(keep)
      })
      if (submitted.current && !readable.has(submitted.current.project)) {
        submitted.current = undefined
        restored.current = ''
      }
    }
    const last = submitted.current
    const extra = guidance.current
    const job = next.job
    const sent = last && job?.id === last.id ? last : undefined
    // 电脑回传的 prompt 可能已脱敏。原始内容仅在当前设备内存保留到本轮启动。
    setOriginal((old) => {
      const input = sent ?? old
      return input &&
        job &&
        input.id === job.id &&
        input.epoch === next.epoch &&
        input.thread &&
        input.thread === job.thread &&
        input.project === job.project &&
        next.remote.includes(job.project) &&
        !job.turn &&
        (isActive(job) || isThreadBlocked(job))
        ? input
        : undefined
    })
    const guided =
      extra && job?.id === extra.id && job.acceptedGuidance?.includes(extra.requestId)
        ? extra
        : undefined
    if (job) {
      // 继续分支使用独立的临时草稿，绝不把原会话后续输入的内容迁入分支。
      const from =
        job.project + ':' + (sent && !sent.forkFromJob ? sent.thread || '' : '@' + job.id)
      const to = job.project + ':' + (job.thread || '@' + job.id)
      const recovered = restored.current
      setDrafts((old) => {
        const prior =
          sent && recovered === sent.id
            ? sent
            : guided && recovered === guided.requestId
              ? guided
              : undefined
        const key = sent ? from : to
        if (prior && old[key]?.trim() === prior.text) {
          return { ...old, [key]: '' }
        }
        if (from === to || !old[from] || old[to]) {
          return old
        }
        const updated = { ...old, [to]: old[from] }
        delete updated[from]
        return updated
      })
    }
    if (sent || guided) {
      if (sent) {
        submitted.current = undefined
      }
      if (guided) {
        guidance.current = undefined
      }
      restored.current = ''
      setNotice('')
    } else if (
      (last && next.epoch !== last.epoch) ||
      (activeEpoch.current && next.epoch !== activeEpoch.current)
    ) {
      submitted.current = undefined
      guidance.current = undefined
      setNotice('电脑已重新连接或授权已变更。请先检查会话，确认上一条任务是否已执行。')
    }
    setDisconnected(false)
    activeEpoch.current = isActive(next.job) ? next.epoch : ''
    setState(next)
  }
  function synchronize(next: RemoteState | undefined, expected: number) {
    // 防止慢速工作区快照覆盖更晚收到的审批、提交或停止结果。
    if (expected !== revision.current || inFlight.current) {
      return
    }
    if (next) {
      apply(next)
    } else {
      readOnly()
    }
  }
  async function request(
    op: Operation,
    params?: object,
    draft?: { key: string; value: string; ticket: string }
  ) {
    if (
      !client ||
      document.hidden ||
      (inFlight.current && (op === 'activity' || inFlight.current !== 'activity'))
    ) {
      return
    }
    if (draft) {
      restored.current = ''
      setDrafts((old) => ({ ...old, [draft.key]: '' }))
    }
    const seq = ++revision.current
    let recheck = false
    inFlight.current = op
    if (op !== 'activity') {
      setPending(op)
      setNotice('')
    }
    try {
      const next = await client.call<RemoteState>(op, params)
      if (seq !== revision.current) {
        return
      }
      if (op === 'steer' && (!draft || !next.job?.acceptedGuidance?.includes(draft.ticket))) {
        throw Error('steer_closed')
      }
      apply(next)
    } catch (error) {
      if (seq !== revision.current) {
        return
      }
      const reason = error instanceof Error ? error.message : 'offline'
      if (['unlinked', 'login', 'scope'].includes(reason)) {
        fail(error)
        return
      }
      if (op === 'activity') {
        if (reason === 'denied' || reason === 'unsupported') {
          readOnly()
          setNotice('当前连接仅支持查看。请在电脑上确认手机服务和执行权限。')
        } else if (reason !== 'busy') {
          setDisconnected(true)
        }
        return
      }
      if (draft) {
        // 发送期间输入框始终可编辑。失败时绝不覆盖已经写好的下一条。
        restored.current = draft.ticket
        setDrafts((old) => (old[draft.key] ? old : { ...old, [draft.key]: draft.value }))
      }
      if (Object.hasOwn(failures, reason)) {
        if (op === 'submit') {
          submitted.current = undefined
        }
        if (op === 'steer' && !['unavailable', 'timeout'].includes(reason)) {
          guidance.current = undefined
        }
        recheck =
          op === 'steer' ||
          ['expired', 'denied', 'busy', 'conflict', 'fork_changed'].includes(reason)
        if (op === 'steer' && ['expired', 'conflict'].includes(reason)) {
          setNotice(failures.steer_closed)
        } else if (op === 'steer' && ['unavailable', 'timeout'].includes(reason)) {
          setNotice('暂未确认引导是否送达。请先核对当前进度，避免重复发送。')
        } else if (op === 'stop' && params && 'withdraw' in params && reason === 'expired') {
          setNotice('消息已离开等待队列，未撤回，请核对当前状态。')
        } else if (op === 'submit' && reason === 'expired') {
          setNotice('执行授权已更新，请核对最新会话后再发送。')
        } else {
          setNotice(remoteError(reason))
        }
      } else {
        setDisconnected(true)
        setNotice(
          op === 'steer'
            ? '暂未确认引导是否送达，请恢复连接后核对当前任务。'
            : op === 'submit'
              ? '未确认是否送达。恢复连接后，可原样重试同一条任务。'
              : '操作结果还未确认，请核对最新任务状态。'
        )
      }
    } finally {
      if (seq === revision.current) {
        inFlight.current = undefined
        if (op !== 'activity') {
          setPending(undefined)
          if (recheck) {
            void refresh()
          }
        }
      }
    }
  }
  function refresh() {
    return request('activity')
  }
  const active = isActive(state?.job)
  const ready = !!state
  useEffect(() => {
    if (!client || !ready || hidden) {
      return
    }
    const update = () => void refresh()
    const timer = window.setInterval(update, active || disconnected ? 2000 : 15000)
    window.addEventListener('online', update)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('online', update)
    }
  }, [client, ready, hidden, active, disconnected])
  const blocked =
    state?.job && isThreadBlocked(state.job) && state.remote.includes(state.job.project)
      ? state.job
      : undefined
  const retryPrompt =
    blocked &&
    (original?.text ??
      (/\[(?:密钥)?已隐藏\]|\[已截断\]/.test(blocked.prompt) ? undefined : blocked.prompt))
  useEffect(() => {
    if (blocked && retryPrompt) {
      const key = blocked.project + ':' + blocked.thread
      // 只在首次获知未发送时恢复一次。轮询不会覆盖手动修改或清空的内容。
      setDrafts((old) => (old[key] ? old : { ...old, [key]: retryPrompt }))
    }
  }, [blocked?.id, retryPrompt])
  function submit(target: Target, retryId?: string, fork = false, queue = false) {
    const key = draftKey(target, state?.job)
    if (
      retryId &&
      (retryId !== blocked?.id ||
        blocked.project !== target.project ||
        blocked.thread !== target.id ||
        disconnected)
    ) {
      return
    }
    if (fork && (!retryId || blocked?.error !== 'thread_busy' || blocked.canFork !== true)) {
      return
    }
    if (queue && (!retryId || fork || !state?.queue?.includes(target.project))) {
      return
    }
    const queueFromJob = queue ? retryId : undefined
    const forkFromJob = fork ? retryId : undefined
    const text = retryId ? retryPrompt : drafts[key]?.trim()
    if (
      !state?.remote.includes(target.project) ||
      !text ||
      text.length > 4000 ||
      active ||
      pending ||
      (inFlight.current && inFlight.current !== 'activity') ||
      document.hidden
    ) {
      return
    }
    if (text.includes('\0')) {
      setNotice('消息中含有不支持的字符，请检查后重试。')
      return
    }
    const last = submitted.current
    const thread = target.id || undefined
    // 未收到提交结果时，使用原先的幂等标识。绝不自动重发任务或代替用户审批。
    const submission =
      last &&
      last.project === target.project &&
      last.thread === thread &&
      last.forkFromJob === forkFromJob &&
      last.queueFromJob === queueFromJob &&
      last.text === text &&
      last.epoch === state.epoch
        ? last
        : {
            id: uniqueId(),
            epoch: state.epoch,
            project: target.project,
            thread,
            text,
            ...(forkFromJob ? { forkFromJob } : {}),
            ...(queueFromJob ? { queueFromJob } : {}),
          }
    submitted.current = submission
    guidance.current = undefined
    const draft =
      !fork && (!retryId || drafts[key]?.trim() === text)
        ? { key, value: drafts[key], ticket: submission.id }
        : undefined
    void request('submit', submission, draft)
    return submission.id
  }
  function steer(target: Target, job: RemoteJob) {
    const key = draftKey(target, job)
    const text = drafts[key]?.trim()
    if (
      !state ||
      !state.remote.includes(target.project) ||
      state.job?.id !== job.id ||
      state.job.provider === 'dsh' ||
      state.job.turn !== job.turn ||
      job.project !== target.project ||
      (target.id ? target.id !== job.thread : target.watch !== job.id) ||
      !job.turn ||
      job.state !== 'running' ||
      !job.canSteer ||
      !text ||
      text.length > 4000 ||
      pending ||
      document.hidden ||
      (inFlight.current && inFlight.current !== 'activity')
    ) {
      return
    }
    if (text.includes('\0')) {
      setNotice('消息中含有不支持的字符，请检查后重试。')
      return
    }
    const last = guidance.current
    const message =
      last &&
      last.id === job.id &&
      last.epoch === state.epoch &&
      last.turn === job.turn &&
      last.text === text
        ? last
        : { id: job.id, turn: job.turn, epoch: state.epoch, requestId: uniqueId(), text }
    guidance.current = message
    void request('steer', message, { key, value: drafts[key], ticket: message.requestId })
  }
  function answer(job: RemoteJob, accept: boolean) {
    const approval = job.approval
    if (
      !approval ||
      job.id !== state?.job?.id ||
      state.job.approval?.id !== approval.id ||
      !client ||
      client.now() >= approval.expires
    ) {
      void refresh()
      return
    }
    return request('answer', { id: job.id, approval: approval.id, accept })
  }
  return {
    state,
    active,
    ready,
    notice,
    pending,
    disconnected,
    retryPrompt,
    revision,
    clearNotice: () => setNotice(''),
    canRun: (project: string) => !!state?.remote.includes(project),
    draft: (target: Target) => drafts[draftKey(target, state?.job)] || '',
    setDraft,
    submit,
    steer,
    answer,
    refresh,
    reset,
    synchronize,
    stop: (id: string, withdraw = false) =>
      request('stop', { id, ...(withdraw ? { withdraw: true } : {}) }),
  }
}
export type Remote = ReturnType<typeof useRemote>
