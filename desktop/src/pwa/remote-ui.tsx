import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowUp,
  ArrowsClockwise,
  CaretRight,
  FileText,
  Laptop,
  ShieldCheck,
  Stop,
  TerminalWindow,
  X,
} from '@phosphor-icons/react'
import type { Client, Thread } from './client'
import type { Approval, RemoteJob } from './remote-types'
import { isActive, isThreadBlocked, remoteError, type Remote } from './remote-control'
import { ProviderIcon, providerName, type Provider } from './provider-icons'
import './remote-ui.css'

const progress = {
  starting: '正在连接',
  running: '正在执行',
  approval: '等待审批',
  completed: '任务已完成',
  failed: '任务未完成',
  stopped: '任务已停止',
}
function jobLabel(job: RemoteJob) {
  if (job.queue === 'withdrawn') {
    return '排队消息已撤回'
  }
  if (isActive(job)) {
    if (job.queue === 'waiting') {
      return '已排队 · 等待原会话空闲'
    }
    if (job.queue === 'checking') {
      return '正在核对原会话'
    }
    if (job.queue === 'accepted' && job.state === 'running') {
      return '原会话已接收'
    }
  }
  return progress[job.state]
}
function Sheet({
  title,
  children,
  close,
}: {
  title: string
  children: ReactNode
  close: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog className="remote-sheet" ref={dialog} aria-label={title} onCancel={close}>
      <header>
        <h2>{title}</h2>
        <button className="icon" onClick={close} aria-label="关闭">
          <X />
        </button>
      </header>
      {children}
    </dialog>
  )
}
export function GrantGuide({
  supported,
  project,
  provider,
  close,
  refresh,
}: {
  supported: boolean
  project: string
  provider?: Provider
  close: () => void
  refresh: () => void
}) {
  return (
    <Sheet title="开启远程执行" close={close}>
      <div className="remote-body">
        <div className="remote-id">
          <ProviderIcon provider={provider} />
          当前仅可查看 {providerName(provider)}「{project}」的会话。
        </div>
        {!supported && <p>当前连接未提供远程执行。请先确认电脑上的 CoWork 和手机服务已更新。</p>}
        <ol>
          <li>在电脑上打开 CoWork，点击左下角「手机与权限」，再选「手机配对」。</li>
          <li>在已绑定设备中找到这台手机，点击「管理执行权限」。</li>
          <li>
            {provider === 'dsh'
              ? '在 DeepSeek Harness 下为这个工作区选择「可执行」，'
              : '勾选这个工作区，'}
            点击「核对权限」，再点「确认授权」。
          </li>
        </ol>
        <p>
          {provider === 'dsh'
            ? '授权后可以读取项目文件，每次修改文件都需要你确认。暂不支持运行终端命令。'
            : '授权后，手机可以让电脑运行命令、修改工作区文件，并审批这台手机发起的操作。'}
        </p>
      </div>
      <button
        className="primary"
        onClick={() => {
          close()
          refresh()
        }}
      >
        <ArrowsClockwise />
        刷新权限
      </button>
    </Sheet>
  )
}

function ApprovalSheet({
  approval,
  project,
  provider,
  now,
  answer,
  close,
  pending,
}: {
  approval: Approval
  project: string
  provider?: Provider
  now: Client['now']
  answer: (accept: boolean) => void
  close: () => void
  pending: boolean
}) {
  const [time, setTime] = useState(now)
  useEffect(() => {
    const timer = window.setInterval(() => setTime(now()), 1000)
    return () => window.clearInterval(timer)
  }, [now])
  const ttl = Math.ceil((approval.expires - time) / 1000)
  const label = { command: '执行命令', file: '修改文件', permissions: '申请权限' }[approval.kind]
  const Icon = { command: TerminalWindow, file: FileText, permissions: ShieldCheck }[approval.kind]
  return (
    <Sheet title={'审批 ' + providerName(provider) + ' 操作'} close={close}>
      <div className="remote-body">
        <div className="remote-id">
          <Laptop />
          {project}
        </div>
        <h3>
          <Icon />
          {label}
        </h3>
        <p>{approval.title}</p>
        <pre>{approval.detail}</pre>
        <p>请核对实际操作和影响范围。只允许你了解并信任的请求。</p>
      </div>
      <small>
        {ttl > 0
          ? '剩余 ' + Math.floor(ttl / 60) + ' 分 ' + String(ttl % 60).padStart(2, '0') + ' 秒'
          : '审批已过期，请等待电脑更新任务状态。'}
      </small>
      <div className="remote-decide">
        <button disabled={pending || ttl <= 0} onClick={() => answer(false)}>
          拒绝
        </button>
        <button disabled={pending || ttl <= 0} className="primary" onClick={() => answer(true)}>
          仅允许此次
        </button>
      </div>
    </Sheet>
  )
}
function TaskIcon({ job }: { job: RemoteJob }) {
  return (
    <span aria-hidden className={'task-icon' + (isActive(job) && !job.approval ? ' working' : '')}>
      <ProviderIcon provider={job.provider} size={23} />
    </span>
  )
}

export function StopTask({ job, remote }: { job: RemoteJob; remote: Remote }) {
  if (job.queue === 'waiting') {
    return (
      <button disabled={!!remote.pending} onClick={() => void remote.stop(job.id, true)}>
        撤回
      </button>
    )
  }
  return (
    <button
      className="icon remote-stop"
      aria-label="停止任务"
      title="停止任务"
      disabled={!!remote.pending}
      onClick={() => void remote.stop(job.id)}
    >
      <Stop weight="fill" />
    </button>
  )
}
export function JobLink({
  job,
  project,
  onClick,
}: {
  job: RemoteJob
  project: string
  onClick: () => void
}) {
  return (
    <button className="remote-link" onClick={onClick}>
      {job.approval ? <ShieldCheck /> : <TaskIcon job={job} />}
      <div>
        <strong>
          {isThreadBlocked(job) ? '消息未发送' : jobLabel(job)} · {providerName(job.provider)}
        </strong>
        <small>
          {project} · {job.prompt}
        </small>
      </div>
      <CaretRight />
    </button>
  )
}
export function RemoteNotice({ remote }: { remote: Remote }) {
  if (!remote.notice && !remote.disconnected) {
    return null
  }
  return (
    <div className="error remote-note" role="alert">
      <span>{remote.notice || '与电脑的连接中断，正在重试…'}</span>
      {remote.disconnected ? (
        <button onClick={() => void remote.refresh()}>重新连接</button>
      ) : (
        <button aria-label="关闭提示" onClick={remote.clearNotice}>
          <X size={16} />
        </button>
      )}
    </div>
  )
}
export function TaskStatus({
  job,
  remote,
  project,
  now,
  hidden,
}: {
  job: RemoteJob
  remote: Remote
  project: string
  now: Client['now']
  hidden: boolean
}) {
  const [review, setReview] = useState('')
  if (!isActive(job)) {
    return (
      <div className="remote-end" role="status">
        {job.state === 'failed'
          ? remoteError(job.error, job.provider, job.busyReason)
          : jobLabel(job)}
      </div>
    )
  }
  const approval = job.state === 'approval' ? job.approval : undefined
  return (
    <div className="speaker task-speaker">
      <TaskIcon job={job} />
      <span className="task-name">{providerName(job.provider)}</span>
      <span className="task-status" role="status">
        {remote.pending === 'answer'
          ? '正在提交决定'
          : remote.pending === 'stop'
            ? '正在停止'
            : jobLabel(job)}
      </span>
      {approval && (
        <>
          <button
            className="primary review-request"
            disabled={!!remote.pending}
            onClick={() => setReview(approval.id)}
          >
            查看并审批
          </button>
          {!hidden && review === approval.id && (
            <ApprovalSheet
              key={approval.id}
              approval={approval}
              provider={job.provider}
              project={project}
              now={now}
              pending={!!remote.pending}
              close={() => setReview('')}
              answer={(accept) => {
                setReview('')
                void remote.answer(job, accept)
              }}
            />
          )}
        </>
      )}
    </div>
  )
}

export function ThreadRecovery({
  job,
  remote,
  disabled,
  retry,
  newChat,
}: {
  job: RemoteJob
  remote: Remote
  disabled: boolean
  retry: (fork: boolean, queue?: boolean) => void
  newChat: () => void
}) {
  const unavailable = disabled || !!remote.pending || remote.disconnected
  const offerBranch = job.error === 'thread_busy' && job.canFork === true && !!remote.retryPrompt
  return (
    <div className="thread-recovery">
      {!remote.retryPrompt && <p>原消息有内容已隐藏，请核对后重新输入。</p>}
      {offerBranch && (
        <p>
          「带上下文继续」会在同一项目创建分支，沿用最近已完成的对话并发送原消息。原会话保留，两个会话共用工作目录。
        </p>
      )}
      {remote.retryPrompt && (
        <div className="remote-decide">
          <button disabled={unavailable} onClick={() => retry(false)}>
            重试原消息
          </button>
          {remote.state?.queue?.includes(job.project) && (
            <button
              disabled={unavailable}
              onClick={() => {
                if (
                  window.confirm(
                    '原会话空闲后发送原消息？最多等待 15 分钟，等待期间可撤回，离线后仍可能执行。服务重启后不补发。'
                  )
                ) {
                  retry(false, true)
                }
              }}
            >
              排队发送到原会话
            </button>
          )}
          {offerBranch && (
            <button className="primary" disabled={unavailable} onClick={() => retry(true)}>
              带上下文继续
            </button>
          )}
        </div>
      )}
      {job.error === 'thread_busy' && (
        <button className="subtle" disabled={disabled || !!remote.pending} onClick={newChat}>
          新建会话
        </button>
      )}
    </div>
  )
}

function fitDraft(el: HTMLTextAreaElement) {
  el.style.height = 'auto'
  el.style.height = el.scrollHeight + 'px'
}

export function Composer({
  job,
  thread,
  remote,
  disabled,
  send,
}: {
  job?: RemoteJob
  thread: Thread & { watch?: string }
  remote: Remote
  disabled: boolean
  send: () => void
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const draft = remote.draft(thread)
  const n = draft.trim().length
  const submitting = remote.pending === 'submit'
  const guiding = remote.pending === 'steer'
  const assistant = providerName(thread.provider)
  // DeepSeek 仅保留草稿，等待本轮结束后由用户决定是否发送。
  const steerMode = !!job && thread.provider !== 'dsh'
  const available = job
    ? steerMode && job.state === 'running' && job.canSteer
    : !remote.active && !disabled
  const ready = !!available && !remote.pending && n > 0 && n <= 4000
  function composerHint() {
    if (submitting) {
      return '正在发送到电脑…'
    }
    if (guiding) {
      return '正在向当前任务发送引导…'
    }
    if (job && !steerMode) {
      return '可先写草稿，本轮结束后再发送'
    }
    if (job?.state === 'approval') {
      return '可先输入，处理审批后再引导'
    }
    if (job) {
      return available ? '引导会补充当前任务的要求，不会中断执行' : '可先输入，任务就绪后即可引导'
    }
    if (remote.active) {
      return '其他会话正在执行，结束后可发送'
    }
    return thread.provider === 'dsh'
      ? 'DeepSeek Harness 在电脑上处理任务'
      : 'Codex 可在此工作区运行命令、修改文件'
  }
  function deliver() {
    if (!ready) {
      return
    }
    if (job) {
      remote.steer(thread, job)
    } else {
      send()
    }
  }
  useLayoutEffect(() => {
    fitDraft(ref.current!)
  }, [draft])
  useLayoutEffect(() => {
    // 屏幕旋转、发送箭头切换为「引导」等会改变实际行宽，草稿本身未必改变。
    const el = ref.current!
    let width = el.clientWidth
    const observer = new ResizeObserver(() => {
      if (el.clientWidth !== width) {
        width = el.clientWidth
        fitDraft(el)
      }
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    // iOS 键盘调整可视范围，但布局视口通常保持不变。
    const viewport = window.visualViewport
    const root = ref.current?.closest('main')
    if (!viewport || !root) {
      return
    }
    function resize() {
      if (viewport && root && viewport.scale === 1) {
        root.style.height = viewport.height + 'px'
        root.style.top = viewport.offsetTop + 'px'
      }
    }
    resize()
    viewport.addEventListener('resize', resize)
    viewport.addEventListener('scroll', resize)
    return () => {
      viewport.removeEventListener('resize', resize)
      viewport.removeEventListener('scroll', resize)
      root.style.removeProperty('height')
      root.style.removeProperty('top')
    }
  }, [])
  return (
    <footer className="remote-composer">
      <div>
        <textarea
          rows={1}
          ref={ref}
          aria-label={'发给 ' + assistant}
          placeholder={
            steerMode
              ? '补充要求或写下一条消息…'
              : job
                ? '写下一条消息…'
                : thread.id
                  ? '继续这条会话…'
                  : thread.provider === 'dsh'
                    ? '发给 DeepSeek Harness…'
                    : '让 Codex 在电脑上做什么？'
          }
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          value={draft}
          onChange={(e) => remote.setDraft(thread, e.target.value)}
          onKeyDown={(e) => {
            if (
              ready &&
              !e.nativeEvent.isComposing &&
              e.key === 'Enter' &&
              (e.ctrlKey || e.metaKey)
            ) {
              e.preventDefault()
              deliver()
            }
          }}
        />
        <button
          className={steerMode ? 'remote-steer' : 'icon'}
          aria-label={steerMode ? '引导' : '发送'}
          disabled={!ready}
          onClick={deliver}
        >
          {submitting || guiding ? (
            <span className="spinner" />
          ) : steerMode ? (
            '引导'
          ) : (
            <ArrowUp weight="bold" />
          )}
        </button>
      </div>
      <small>
        {composerHint()}
        {n > 3400 && <span className={n > 4000 ? 'danger' : ''}>{n} / 4000</span>}
      </small>
    </footer>
  )
}
