import { sourceUrl } from '../services'
import { Fragment, memo, useState, useRef, useEffect, useLayoutEffect, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowRight,
  ArrowsClockwise,
  CaretLeft,
  CaretRight,
  CheckCircle,
  DeviceMobile,
  FolderOpen,
  FileCode,
  ImageSquare,
  TerminalWindow,
  Wrench,
  Laptop,
  LockKey,
  ChatCircleText,
  MagnifyingGlass,
  NotePencil,
  PlusSquare,
  Share,
  SignOut,
  LinkBreak,
  X,
} from '@phosphor-icons/react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  openLink,
  captureInvite,
  clearInvite,
  normalizeInvite,
  validInvite,
  logout,
  type Client,
  type Snapshot,
  type Thread,
  type Stage,
  type Page,
} from './client'
import './app.css'
import { useRemote, isActive, isThreadBlocked } from './remote-control'
import {
  Composer,
  GrantGuide,
  JobLink,
  RemoteNotice,
  TaskStatus,
  StopTask,
  ThreadRecovery,
} from './remote-ui'
import { ProviderIcon, providerName, type Provider } from './provider-icons'
import type { DisplayMessage } from './execution-types'
import type { RemoteJob } from './remote-types'
import { GroupInbox } from './group-inbox'
import { PublishText } from './publish-text'
import { PhoneAgentPanel } from './agent-panel'
import { useThreadOptions, threadKey } from './thread-options'
type Chat = Thread & { watch?: string }

const errors: Record<string, string> = {
  scope: '电脑上的账号或工作区权限已变化，请在电脑上检查。',
  missing: '这条会话已移动或归档，请返回列表刷新。',
  expired: '翻页已过期，请重新打开这条会话。',
  invitation: '邀请已过期、已使用或被取消。请在目标电脑上获取新邀请。',
  inviteLimit: '邀请码尝试次数过多，请 5 分钟后重新获取邀请码。',
  invalid: '连接校验失败，请检查手机时间并重新连接。',
  storage: '请在浏览器的普通窗口中打开，并允许网站保存设备信息。',
  changed: '电脑设备密钥已变化。请先在电脑上核实设备，再清除此站点的配对信息。',
  busy: '电脑正在同步，请稍后再试。',
  offline: '暂时无法连接。请检查手机网络，并确认电脑已唤醒、联网且正在运行 CoWork。',
  unavailable: '暂时读不到会话，请在电脑上检查相应助手的登录状态。',
  failed: '统一登录没有完成，请重新登录。',
}
const android = /Android/i.test(navigator.userAgent)
const kind = android
  ? 'Android'
  : /iPhone/.test(navigator.userAgent)
    ? 'iPhone'
    : /iPad/.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
      ? 'iPad'
      : '浏览器'
const standalone =
  matchMedia('(display-mode: standalone)').matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone
const nameOf = (error: unknown) => (error instanceof Error ? error.message : 'offline')
function date(seconds: number) {
  const day = new Date(seconds * 1000)
  const today = new Date()
  if (day.toDateString() === today.toDateString()) {
    return day.toTimeString().slice(0, 5)
  }
  if (day.getFullYear() !== today.getFullYear()) {
    return day.toLocaleDateString('zh-CN')
  }
  return day.getMonth() + 1 + ' 月 ' + day.getDate() + ' 日'
}
function Brand() {
  return (
    <div className="brand">
      <img width="31" height="31" src="./icon-180.png" alt="" />
      Agents CoWork
    </div>
  )
}
function Artwork() {
  return (
    <div className="art" aria-hidden="true">
      <div className="computer">
        <div className="screen">
          <div className="rail">
            <i />
            <i />
            <i />
          </div>
          <div className="mock">
            <span />
            <span />
            <span />
            <span />
            <span />
          </div>
        </div>
      </div>
      <div className="phone">
        <div>
          <img src="./icon-180.png" width="36" height="36" alt="" />
        </div>
      </div>
      <div className="badge">
        <LockKey weight="fill" size={17} />
      </div>
    </div>
  )
}
function Install({ close }: { close: () => void }) {
  return (
    <div className="shade" onClick={close}>
      <section
        className="sheet"
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <header>
          <h2>添加到主屏幕</h2>
          <button className="icon" onClick={close} aria-label="关闭">
            <X />
          </button>
        </header>
        <p>
          <Share />
          {android ? '用 Chrome 打开本页，点右上角菜单。' : '用 Safari 打开本页，轻点「分享」。'}
        </p>
        <p>
          <PlusSquare />
          {android
            ? '选择「安装应用」或「添加到主屏幕」。'
            : '选择「添加到主屏幕」，再点「添加」。'}
        </p>
        <p>
          <DeviceMobile />
          从主屏幕打开 CoWork，再登录并配对。
        </p>
        <small>建议先添加到主屏幕，再从同一入口登录，避免重复配对。</small>
      </section>
    </div>
  )
}
const actionIcons = {
  command: TerminalWindow,
  file: FileCode,
  image: ImageSquare,
  search: MagnifyingGlass,
  tool: Wrench,
}
function Actions({ items }: { items: DisplayMessage[] }) {
  const rows = items.map(({ activity, text }, index) => {
    if (!activity) {
      return null
    }
    const { kind, state, added, removed } = activity
    const Icon = actionIcons[kind]
    return (
      <div key={index} className="action-row" data-state={state}>
        <Icon size={17} aria-hidden />
        <span>
          {text}
          {kind === 'file' && (added != null || removed != null) && (
            <span className="action-diff">
              {added != null && (
                <span className="added" aria-label={'新增 ' + added + ' 行'}>
                  +{added}
                </span>
              )}
              {removed != null && (
                <span className="removed" aria-label={'删除 ' + removed + ' 行'}>
                  -{removed}
                </span>
              )}
            </span>
          )}
        </span>
      </div>
    )
  })
  return items.length < 4 ? (
    <div className="action-list">{rows}</div>
  ) : (
    <details open className="action-list">
      <summary>
        {items.length} 项操作 <CaretRight size={14} aria-hidden />
      </summary>
      {rows}
    </details>
  )
}
const Reply = memo(function Reply({ text }: { text: string }) {
  return (
    <article>
      <Markdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        components={{
          a: ({ children }) => <span>{children}</span>,
          img: () => null,
          input: () => null,
        }}
      >
        {text}
      </Markdown>
    </article>
  )
})

// 历史和执行中共用渲染路径。仅合并相邻的操作，保留每条回复在执行过程中的位置。
const Messages = memo(function Messages({
  messages,
  provider,
  status,
}: {
  messages: DisplayMessage[]
  provider?: Provider
  status?: ReactNode
}) {
  const groups: DisplayMessage[][] = []
  for (const message of messages) {
    const last = groups.at(-1)
    if (message.activity && last?.[0].activity) {
      last.push(message)
    } else {
      groups.push([message])
    }
  }
  // 引导也属于用户消息。仅最后一段助手回复显示实时状态，尚无输出时也保留头像。
  const current = groups.findLastIndex((items) => items[0].user) + 1
  return (
    <>
      {groups.map((items, i) => {
        const first = items[0]
        if (first.user) {
          return (
            <div className="question" key={i}>
              {first.text}
            </div>
          )
        }
        return (
          <Fragment key={i}>
            {(i === 0 || groups[i - 1][0].user) &&
              (i === current && status ? (
                status
              ) : (
                <div className="speaker">
                  <ProviderIcon provider={provider} size={23} />
                  {providerName(provider)}
                </div>
              ))}
            {first.activity ? <Actions items={items} /> : <Reply text={first.text} />}
          </Fragment>
        )
      })}
      {current === groups.length && status}
    </>
  )
})

function App() {
  const [account, setAccount] = useState('')
  const [invite, setInvite] = useState('')
  const [choose, setChoose] = useState(false)
  const [client, setClient] = useState<Client>()
  const [stage, setStage] = useState<Stage>()
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [tab, setTab] = useState<'projects' | 'recent' | 'groups'>('projects')
  const [assistant, setAssistant] = useState<Provider | 'all'>('all')
  const [project, setProject] = useState('')
  const [thread, setThread] = useState<Chat>()
  const [guide, setGuide] = useState('')
  const [page, setPage] = useState<Page>()
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [install, setInstall] = useState(false)
  const [settings, setSettings] = useState(false)
  const [login, setLogin] = useState(false)
  const [time, setTime] = useState('')
  const [hidden, setHidden] = useState(document.hidden)
  const [resumeFailed, setResumeFailed] = useState(false)
  const [resumeRetry, setResumeRetry] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const log = useRef<HTMLDivElement>(null)
  const version = useRef(0)
  const historyTop = useRef(0)
  const listTop = useRef(0)
  const projectTop = useRef(0)
  const loading = useRef(false)
  const remote = useRemote(snapshot ? client : undefined, hidden, fail)
  const recents = useThreadOptions(client?.preferenceKey)
  const [menu, more] = useState('')
  const job = remote.state?.job
  useEffect(() => {
    if (job?.thread && (job.turn || job.state === 'completed') && client) {
      const current = {
        id: job.thread,
        project: job.project,
        provider: job.provider,
        updated: 0,
        title: '',
        branch: '',
      }
      if (!recents.get(current).mobile) {
        recents.update(current, { mobile: true })
      }
    }
  }, [client, job?.id, job?.thread, job?.turn, job?.state])
  const watching =
    job &&
    thread?.project === job.project &&
    (job.id === thread.watch ||
      ((isActive(job) || isThreadBlocked(job)) && thread.id === job.thread))
      ? job
      : undefined
  const finished = useRef('')
  const pinned = useRef(true)
  const nav = useRef({ project: '', thread: false })
  nav.current = { project, thread: !!thread }
  function reset() {
    remote.reset()
    setResumeFailed(false)
    setGuide('')
    finished.current = ''
    setTab('projects')
    setAssistant('all')
    historyTop.current = 0
    listTop.current = 0
    projectTop.current = 0
    version.current++
    setClient(undefined)
    setChoose(false)
    setInvite('')
    setStage(undefined)
    setSnapshot(undefined)
    setPage(undefined)
    setProject('')
    setThread(undefined)
    setQuery('')
    setSettings(false)
    setTime('')
    setBusy(false)
    loading.current = false
  }
  function chooseMac() {
    reset()
    clearInvite()
    setError('')
    setChoose(true)
  }
  function fail(e: unknown) {
    const reason = nameOf(e)
    if (reason === 'invitation' || reason === 'inviteLimit') {
      chooseMac()
    }
    if (reason === 'login' || reason === 'unlinked' || reason === 'scope') {
      reset()
      setLogin(reason === 'login')
      if (reason === 'unlinked') {
        void boot()
      }
    }
    setError(
      reason === 'login' || reason === 'unlinked'
        ? ''
        : Object.hasOwn(errors, reason)
          ? errors[reason]
          : errors.offline
    )
  }
  async function run(task: (live: () => boolean) => Promise<void>) {
    if (loading.current) {
      return
    }
    const id = ++version.current
    const live = () => id === version.current
    loading.current = true
    setBusy(true)
    setError('')
    try {
      await task(live)
    } catch (e) {
      if (live()) {
        fail(e)
      }
    } finally {
      if (live()) {
        loading.current = false
        setBusy(false)
      }
    }
  }
  async function sync(c: Client, live: () => boolean) {
    const revision = remote.revision.current
    const { control, ...snap } = await c.call<Snapshot>('snapshot')
    if (!live()) {
      return
    }
    remote.synchronize(control, revision)
    snap.threads.sort((a, b) => b.updated - a.updated)
    const order = new Map(snap.threads.map((t, i) => [t.project, i] as const).reverse())
    snap.projects.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity))
    setSnapshot(snap)
    setThread((old) => {
      if (!old) {
        return
      }
      const latest = snap.threads.find((t) => t.id === old.id && t.project === old.project)
      return latest ? { ...latest, watch: old.watch } : old
    })
    setTime(new Date().toTimeString().slice(0, 5))
    if (project && !snap.projects.some((p) => p.id === project)) {
      setProject('')
    }
  }
  // 停留在会话内时不会定时重取目录。轮询到撤权后，在下一次绘制前移除旧内容。
  useLayoutEffect(() => {
    if (!snapshot) {
      return
    }
    const readable = remote.state?.readable && new Set(remote.state.readable)
    const projects = readable
      ? snapshot.projects.filter((p) => readable.has(p.id))
      : snapshot.projects
    setAssistant((selected) =>
      projects.some((p) => (p.provider || 'codex') === selected) ? selected : 'all'
    )
    if (!readable) {
      return
    }
    if (projects.length !== snapshot.projects.length) {
      setSnapshot({
        ...snapshot,
        projects,
        threads: snapshot.threads.filter((t) => readable.has(t.project)),
      })
    }
    if (project && !readable.has(project)) {
      setProject('')
      setQuery('')
    }
    if (guide && !readable.has(guide)) {
      setGuide('')
    }
    if (thread && !readable.has(thread.project)) {
      version.current++
      loading.current = false
      setBusy(false)
      setThread(undefined)
      setPage(undefined)
      setGuide('')
      setQuery('')
      setError('此工作区已不可访问，请在电脑上核对授权。')
    }
  }, [snapshot, remote.state?.readable, project, thread, guide])
  async function action(op: string, c = client) {
    if (!c) {
      return
    }
    await run(async (live) => {
      const state = await c.call<Stage>(
        op,
        op === 'confirm' ? { code: stage?.code } : op === 'begin' ? { kind } : {}
      )
      if (!live()) {
        return
      }
      if (op === 'unlink') {
        chooseMac()
        return
      }
      if (state.stage === 'new' && (stage?.stage === 'pending' || stage?.stage === 'ready')) {
        throw Error('invitation')
      }
      setStage(state)
      if (state.stage === 'bound' && !snapshot) {
        await sync(c, live)
      }
    })
  }
  async function boot(input?: string) {
    reset()
    setLogin(false)
    await run(async (live) => {
      const { account, client: c } = await openLink(input)
      if (!live()) {
        return
      }
      setAccount(account)
      if (!c) {
        setChoose(true)
        return
      }
      setClient(c)
      const state = await c.call<Stage>('status')
      if (!live()) {
        return
      }
      if (state.stage === 'new' && !c.invited()) {
        chooseMac()
        return
      }
      setStage(state)
      if (state.stage === 'bound') {
        await sync(c, live)
      }
    })
  }
  function back() {
    setGuide('')
    version.current++
    setBusy(false)
    loading.current = false
    setError('')
    if (nav.current.thread) {
      setThread(undefined)
      setPage(undefined)
    } else if (nav.current.project) {
      setProject('')
      setQuery('')
      listTop.current = projectTop.current
    }
  }
  function goBack() {
    if (history.state?.cowork) {
      history.back()
    } else {
      back()
    }
  }
  async function read(t: Thread, cursor?: string) {
    if (!client) {
      return
    }
    await run(async (live) => {
      const data = await client.call<Page>('history', { thread: t.id, project: t.project, cursor })
      if (!live()) {
        return
      }
      historyTop.current =
        cursor && log.current ? log.current.scrollHeight - log.current.scrollTop : 0
      setPage((old) =>
        cursor && old ? { turns: [...data.turns, ...old.turns], next: data.next } : data
      )
    })
  }
  function select(t: Chat) {
    if (loading.current) {
      return
    }
    if (!thread) {
      listTop.current = list.current?.scrollTop || 0
      history.pushState({ cowork: true }, '')
    }
    recents.update(t, { read: t.updated })
    more('')
    pinned.current = true
    setThread(
      job && remote.active && t.project === job.project && t.id === job.thread
        ? { ...t, watch: job.id }
        : t
    )
    setPage(undefined)
    setError('')
    remote.clearNotice()
    if (t.id) {
      void read(t)
    }
  }
  function newChat(workspaceId: string, prefill?: string) {
    const workspace = snapshot?.projects.find((p) => p.id === workspaceId)
    if (!workspace || loading.current) {
      return
    }
    if (!remote.canRun(workspace.id)) {
      setGuide(workspace.id)
      return
    }
    const target = {
      project: workspace.id,
      provider: workspace.provider,
      id: '',
      title: '新建会话',
      updated: 0,
      branch: '',
    }
    select(target)
    if (prefill && !remote.draft(target)) {
      remote.setDraft(target, prefill)
    }
  }
  function viewJob(j: RemoteJob) {
    const t = snapshot?.threads.find((t) => t.id === j.thread && t.project === j.project)
    select({
      ...(t || {
        project: j.project,
        provider: j.provider,
        id: j.thread || '',
        title: j.prompt.slice(0, 50) || '远程任务',
        branch: '',
        updated: j.updated / 1000,
      }),
      watch: j.id,
    })
  }
  function send(retryId?: string, fork = false, queue = false) {
    if (!thread) {
      return
    }
    const id = remote.submit(thread, retryId, fork, queue)
    if (id) {
      pinned.current = true
      setThread({ ...thread, watch: id })
    }
  }
  // 收到分支提交回执后才离开原会话。正式 ID 入库前，按任务编号保存后续草稿。
  useLayoutEffect(() => {
    if (thread && watching?.forkedFrom && thread.id === watching.forkedFrom) {
      setPage(undefined)
      setThread({ ...thread, id: '', title: '分支会话', watch: watching.id })
    }
  }, [thread, watching])
  // 任务结束后从所属助手重读真实记录，随后用工作区快照更新标题和最近列表。
  useEffect(() => {
    if (!client || !snapshot || busy || loading.current || !job || hidden) {
      return
    }
    if (watching && thread && thread.watch !== job.id && !isThreadBlocked(job)) {
      setThread({ ...thread, watch: job.id })
    }
    if (isActive(job) || finished.current === job.id) {
      return
    }
    finished.current = job.id
    if (
      !watching &&
      !thread &&
      snapshot.threads.some(
        (t) =>
          t.project === job.project &&
          t.id === job.thread &&
          t.updated >= Math.floor(job.updated / 1000)
      )
    ) {
      return
    }
    if (watching && thread && job.thread) {
      setThread({
        ...thread,
        id: job.thread,
        title:
          thread.id && thread.id !== job.forkedFrom
            ? thread.title
            : job.prompt.slice(0, 50) || '新会话',
      })
    }
    void run(async (live) => {
      if (watching && job.thread) {
        const data = await client.call<Page>('history', {
          thread: job.thread,
          project: job.project,
        })
        if (!live()) {
          return
        }
        historyTop.current = 0
        setPage(data)
      }
      await sync(client, live)
    })
  }, [client, snapshot, busy, job?.id, job?.state, watching?.id, hidden])
  useLayoutEffect(() => {
    if (pinned.current && log.current && watching) {
      log.current.scrollTop = log.current.scrollHeight
    }
  }, [watching?.id, watching?.output, watching?.messages, watching?.state])

  useEffect(() => {
    function scan() {
      if (location.hash.startsWith('#pair=')) {
        // 同页扫码也从新邀请启动，丢弃旧连接上的轮询和异步响应。
        location.reload()
      }
    }
    try {
      captureInvite()
    } catch {
      setError(errors.storage)
      setBusy(false)
      return
    }
    window.addEventListener('popstate', back)
    window.addEventListener('hashchange', scan)
    const failed = new URLSearchParams(location.search).has('login')
    history.replaceState(null, '', location.pathname)
    if (failed) {
      setBusy(false)
      setError(errors.failed)
      setLogin(true)
    } else {
      void boot()
    }
    return () => {
      window.removeEventListener('popstate', back)
      window.removeEventListener('hashchange', scan)
    }
  }, [])
  // 从后台恢复时先确认设备仍受信任，保留正在阅读的会话和滚动位置。
  useEffect(() => {
    let eventId = 0
    async function visibility() {
      const id = ++eventId
      setResumeFailed(false)
      if (document.hidden) {
        setHidden(true)
        return
      }
      let verified = true
      try {
        if (client) {
          const result = await client.call<Stage>('status')
          if (id !== eventId) {
            return
          }
          if (result.stage !== 'bound' && snapshot) {
            chooseMac()
            return
          }
          if (result.stage === 'new' && (stage?.stage === 'pending' || stage?.stage === 'ready')) {
            throw Error('invitation')
          }
          setStage(result)
          if (result.stage === 'bound' && snapshot) {
            await remote.refresh()
          }
          if (result.stage === 'bound' && !snapshot && !loading.current) {
            void run((live) => sync(client, live))
          }
        }
      } catch (e) {
        if (id === eventId) {
          if (snapshot && !['login', 'unlinked', 'scope'].includes(nameOf(e))) {
            // 断网时继续遮住内容，保留内存草稿，待重新验证设备后恢复。
            verified = false
            setResumeFailed(true)
          } else {
            reset()
            fail(e)
          }
        }
      } finally {
        if (id === eventId) {
          setHidden(!verified)
        }
      }
    }
    if (!document.hidden && hidden) {
      void visibility()
    }
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pageshow', visibility)
    return () => {
      eventId++
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pageshow', visibility)
    }
  }, [client, snapshot, resumeRetry, stage?.stage])
  useEffect(() => {
    if (!client || hidden || !stage) {
      return
    }
    let stopped = false
    const timer = setInterval(
      () => {
        if (loading.current || document.hidden) {
          return
        }
        if (stage.stage === 'bound' && !thread && !remote.active) {
          void run((live) => sync(client, live))
        } else if (stage.stage === 'bound' && remote.ready) {
          return
        } else if (stage.stage === 'bound') {
          void client
            .call<Stage>('status')
            .then((result) => {
              if (!stopped && result.stage !== 'bound') {
                fail(Error('unlinked'))
              }
            })
            .catch((e) => {
              if (!stopped) {
                fail(e)
              }
            })
        } else if (stage.stage !== 'new') {
          void action('status')
        }
      },
      stage.stage === 'bound' ? (thread ? 20000 : 60000) : 3500
    )
    return () => {
      stopped = true
      clearInterval(timer)
    }
  }, [client, stage, thread, hidden, project, snapshot, remote.active, remote.ready])
  useLayoutEffect(() => {
    if (log.current && page) {
      log.current.scrollTop = log.current.scrollHeight - historyTop.current
    }
  }, [page])
  useLayoutEffect(() => {
    if (list.current) {
      list.current.scrollTop = listTop.current
    }
  }, [project, thread])
  async function signOut() {
    reset()
    clearInvite()
    setAccount('')
    try {
      await logout()
      setLogin(true)
    } catch {
      setError('退出未完成，请检查网络后重试。')
    }
  }
  const current = snapshot?.projects.find((p) => p.id === project)
  const source =
    watching?.forkedFrom &&
    snapshot?.threads.find((t) => t.id === watching.forkedFrom && t.project === watching.project)
  const guideProject = guide && snapshot?.projects.find((p) => p.id === guide)
  const projectName = (id: string) => snapshot?.projects.find((p) => p.id === id)?.name || '工作区'
  const matches = (provider: Provider = 'codex') => assistant === 'all' || assistant === provider
  const writable = thread && remote.canRun(thread.project)
  const recentJob = job && client && client.now() - job.updated < 900000
  const taskLink = job &&
    !watching &&
    (remote.active ||
      (!thread && recentJob && (project ? project === job.project : matches(job.provider)))) && (
      <JobLink job={job} project={projectName(job.project)} onClick={() => viewJob(job)} />
    )
  const execution = watching && isActive(watching)
  const hasTurn =
    watching?.turn &&
    page?.turns.some((t) => t.id === watching.turn && t.messages.some((m) => !m.user))
  const q = query.trim().toLowerCase()
  const found = (...v: string[]) => v.join(' ').toLowerCase().includes(q)
  const providers = new Set(snapshot?.projects.map((p) => p.provider || 'codex'))
  const projects =
    snapshot?.projects.filter((p) => matches(p.provider) && found(p.name, p.directoryHint)) || []
  const recent = !project && tab === 'recent'
  function threadStatus(t: Thread) {
    const pref = recents.get(t)
    const task = job?.thread === t.id && job.project === t.project ? job : undefined
    const status = task?.approval ? '待审批' : task && isActive(task) ? '进行中' : ''
    const fresh = pref.read !== undefined && t.updated > pref.read
    return {
      pref,
      status,
      fresh,
      mobile: !!(pref.mobile || task?.turn || task?.state === 'completed'),
      title: pref.title || t.title,
      rank: status ? 3 : pref.pin ? 2 : fresh ? 1 : 0,
    }
  }
  const threads = recent
    ? (snapshot?.threads ?? [])
        .filter((t) => {
          const { pref, status, fresh, title, mobile } = threadStatus(t)
          const { tab, workspace } = recents
          return (
            matches(t.provider) &&
            (!workspace || t.project === workspace) &&
            found(title, t.title, t.branch, projectName(t.project)) &&
            (tab === '已隐藏'
              ? pref.hide
              : !pref.hide &&
                (tab === '全部' ||
                  (tab === '置顶' && pref.pin) ||
                  (tab === '有更新' && fresh) ||
                  (tab === '手机参与' && mobile) ||
                  tab === status))
          )
        })
        .sort((a, b) => threadStatus(b).rank - threadStatus(a).rank || b.updated - a.updated)
    : snapshot?.threads.filter(
        (t) => (project ? t.project === project : matches(t.provider)) && found(t.title, t.branch)
      ) || []
  const showThreads = project || tab === 'recent'
  const pairing = stage?.stage === 'pending' || stage?.stage === 'ready'
  const warn = error && (
    <div role="alert" className="error">
      {error}
    </div>
  )
  const gear = !login && (client || choose) && (
    <button aria-label="设备与账号" className="icon" onClick={() => setSettings(true)}>
      <DeviceMobile />
    </button>
  )
  const retry = (
    <button className="primary" disabled={busy} onClick={() => void boot()}>
      <ArrowsClockwise />
      重新连接
    </button>
  )

  return (
    <main>
      {hidden && (
        <div className="cover">
          <Brand />
          {resumeFailed && (
            <>
              <p>暂时无法验证设备，请检查网络和电脑连接。</p>
              <button className="primary" onClick={() => setResumeRetry((n) => n + 1)}>
                <ArrowsClockwise />
                重新连接
              </button>
            </>
          )}
        </div>
      )}
      {!snapshot ? (
        <section className="entry">
          <header>
            <Brand />
            {gear}
          </header>
          <div className="center">
            {choose ? (
              <>
                <div className="pairArt">
                  <Laptop />
                  <div className="dots">···</div>
                  <DeviceMobile />
                </div>
                <h1>选择你的电脑</h1>
                <p>在电脑上打开 CoWork 的「手机与权限 → 手机配对」，扫码或输入 8 位数字邀请码。</p>
                <input
                  className="mac-invite"
                  aria-label="电脑邀请码"
                  spellCheck={false}
                  autoComplete="off"
                  autoCapitalize="none"
                  inputMode="numeric"
                  placeholder="0000 0000"
                  value={invite.match(/.{1,4}/g)?.join(' ') || ''}
                  onChange={(e) => {
                    const value = normalizeInvite(e.target.value)
                    setError('')
                    if (/^[0-9]{0,8}$/.test(value)) {
                      setInvite(value)
                    } else {
                      setInvite('')
                      setError('请输入 8 位数字，或直接扫描电脑上的二维码。')
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && validInvite(invite) && !busy) {
                      void boot(invite)
                    }
                  }}
                />
                <small>邀请码由你的电脑生成，5 分钟内有效</small>
              </>
            ) : pairing ? (
              <>
                <div className="pairArt">
                  <Laptop aria-label="电脑" />
                  <div className="dots">···</div>
                  <DeviceMobile />
                </div>
                <h1>{stage.stage === 'ready' ? '电脑已批准' : '在电脑上核对'}</h1>
                <div className="code">
                  {stage.code?.length === 6
                    ? stage.code.slice(0, 3) + ' ' + stage.code.slice(3)
                    : stage.code?.match(/.{4}/g)?.join(' ')}
                </div>
                <p>
                  {stage.stage === 'ready'
                    ? stage.count
                      ? '核对码一致后，确认在此设备上只读访问 ' + stage.count + ' 个工作区。'
                      : '请核对两端数字。绑定后需在电脑上授权工作区。'
                    : '请在电脑的「手机配对」中核对两端数字，一致后点击「允许配对」。'}
                </p>
                <small>
                  {stage.stage === 'ready' ? (
                    <CheckCircle weight="fill" />
                  ) : (
                    <span className="pulse" />
                  )}
                  电脑 {client?.label} · {stage.stage === 'ready' ? '等待本机确认' : '等待电脑批准'}{' '}
                  · {Math.ceil((stage.seconds || 0) / 60)} 分钟内有效
                </small>
              </>
            ) : (
              <>
                <Artwork />
                <h1>
                  {login
                    ? '在手机上查看电脑会话'
                    : stage?.stage === 'new'
                      ? '配对电脑 · ' + client?.label
                      : error
                        ? '连接未完成'
                        : stage?.stage === 'bound'
                          ? '正在同步工作区'
                          : '正在连接'}
                </h1>
                {login ? (
                  <p>
                    配对后可查看工作区和历史消息。
                    <br />
                    在电脑授权后，还能远程发起任务。
                  </p>
                ) : stage?.stage === 'new' ? (
                  <p>
                    统一账号 {client?.account} 已登录。
                    <br />
                    请核对电脑标识，再发起双向配对。
                  </p>
                ) : (
                  !error && <div className="spinner" />
                )}
              </>
            )}
            {warn}
          </div>
          <footer>
            {login && (
              <a className="subtle" href={sourceUrl} target="_blank" rel="noreferrer">
                源代码
              </a>
            )}
            {login ? (
              <a className="primary" href="./login">
                使用统一账号登录 <ArrowRight />
              </a>
            ) : choose ? (
              <>
                <button
                  className="primary"
                  disabled={busy || !validInvite(invite)}
                  onClick={() => void boot(invite)}
                >
                  核对目标电脑 <ArrowRight />
                </button>
                <button className="subtle" disabled={busy} onClick={() => void boot()}>
                  重新连接已绑定的电脑
                </button>
              </>
            ) : pairing ? (
              <>
                {stage.stage === 'ready' && (
                  <button
                    className="primary"
                    disabled={busy}
                    onClick={() => void action('confirm')}
                  >
                    确认绑定 <CheckCircle />
                  </button>
                )}
                <button className="subtle" disabled={busy} onClick={() => void action('unlink')}>
                  取消配对
                </button>
              </>
            ) : stage?.stage === 'new' ? (
              <button className="primary" disabled={busy} onClick={() => void action('begin')}>
                发起配对 <ArrowRight />
              </button>
            ) : error ? (
              retry
            ) : null}
            {!login && !choose && !pairing && (error || stage?.stage === 'new') && (
              <button className="subtle" onClick={chooseMac}>
                选择其他电脑
              </button>
            )}
            {!standalone && !pairing && (login || choose || stage?.stage === 'new') && (
              <button className="subtle" onClick={() => setInstall(true)}>
                <Share />
                添加到主屏幕
              </button>
            )}
          </footer>
        </section>
      ) : tab === 'groups' && client && snapshot.groups && !thread ? (
        <GroupInbox
          hidden={hidden}
          key={client.preferenceKey}
          client={client}
          back={() => setTab('projects')}
        />
      ) : thread ? (
        <section className="conversation">
          <header>
            <button className="icon" aria-label="返回" onClick={goBack}>
              <CaretLeft />
            </button>
            <div className="title">
              <strong>
                {!thread.id && watching ? watching.prompt.slice(0, 50) || '远程任务' : thread.title}
              </strong>
              <small>
                {projectName(thread.project)} · {writable ? '远程执行' : '只读'}
              </small>
            </div>
            <div className="conversation-controls">
              {watching && execution && <StopTask job={watching} remote={remote} />}
              <button
                className={'icon ' + (busy ? 'spin' : '')}
                aria-label="刷新会话"
                disabled={busy || !!remote.pending}
                onClick={() => {
                  if (execution) {
                    void remote.refresh()
                  } else if (thread.id) {
                    void read(thread)
                  } else {
                    void run((live) => sync(client!, live))
                  }
                }}
              >
                <ArrowsClockwise />
              </button>
            </div>
          </header>
          {warn}
          <RemoteNotice remote={remote} />
          {taskLink}
          {watching?.forkedFrom && (
            <div className="remote-branch">
              <span>
                {watching.thread ? '分支会话' : execution ? '正在创建分支' : '未能确认分支会话'}
              </span>
              {source && (
                <button disabled={busy || !!remote.pending} onClick={() => select(source)}>
                  返回原会话
                </button>
              )}
            </div>
          )}
          <div
            ref={log}
            className="scroll chat"
            onScroll={(e) => {
              const el = e.currentTarget
              pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
            }}
          >
            {page?.next && (
              <button
                className="subtle earlier"
                disabled={busy}
                onClick={() => void read(thread, page.next!)}
              >
                {busy ? '正在读取…' : '加载更早消息'}
              </button>
            )}
            {!page &&
              thread.id &&
              !watching &&
              (busy ? (
                <div className="spinner" />
              ) : (
                <button className="subtle" onClick={() => void read(thread)}>
                  重试
                </button>
              ))}
            {!thread.id && !watching && (
              <div className="remote-intro">
                <ProviderIcon provider={thread.provider} size={44} />
                <h2>{projectName(thread.project)}</h2>
                <p>在电脑上创建 {providerName(thread.provider)} 会话。</p>
              </div>
            )}
            {page?.turns.map((turn) =>
              watching?.turn === turn.id && (execution || !hasTurn) ? null : (
                <div key={turn.id}>
                  <Messages messages={turn.messages} provider={thread.provider} />
                </div>
              )
            )}
            {watching && (execution || !hasTurn) && (
              <div className="remote-output" key={watching.id}>
                <div className="question">{watching.prompt}</div>
                <Messages
                  provider={thread.provider}
                  messages={
                    watching.messages?.length
                      ? watching.messages
                      : watching.output
                        ? [{ user: false, text: watching.output }]
                        : []
                  }
                  status={
                    execution && (
                      <TaskStatus
                        job={watching}
                        remote={remote}
                        project={projectName(thread.project)}
                        now={client!.now}
                        hidden={hidden}
                      />
                    )
                  }
                />
              </div>
            )}
            {page && !watching && !page.turns.some((t) => t.messages.length > 0) && (
              <p className="empty">这部分没有可显示的文字消息</p>
            )}
            {watching && !execution && (
              <TaskStatus
                job={watching}
                remote={remote}
                project={projectName(thread.project)}
                now={client!.now}
                hidden={hidden}
              />
            )}
            {watching && isThreadBlocked(watching) && writable && (
              <ThreadRecovery
                job={watching}
                remote={remote}
                disabled={busy || !page}
                retry={(fork, queue) => send(watching.id, fork, queue)}
                newChat={() => newChat(watching.project, remote.retryPrompt)}
              />
            )}
          </div>
          {!writable ? (
            <button className="remote-locked" onClick={() => setGuide(thread.project)}>
              <LockKey />
              只读 · 如何开启远程执行
              <CaretRight />
            </button>
          ) : watching?.forkedFrom && !execution && !watching.thread ? null : (
            <Composer
              thread={thread}
              job={execution ? watching : undefined}
              remote={remote}
              disabled={busy || (!!thread.id && !page)}
              send={send}
            />
          )}
        </section>
      ) : (
        <section className="workspace">
          <header>
            {current ? (
              <button className="icon" aria-label="返回" onClick={goBack}>
                <CaretLeft />
              </button>
            ) : (
              <Brand />
            )}
            <div className="actions">
              <button
                aria-label="同步"
                disabled={busy}
                className={'icon ' + (busy ? 'spin' : '')}
                onClick={() => void run((live) => sync(client!, live))}
              >
                <ArrowsClockwise />
              </button>
              {gear}
            </div>
          </header>
          <div className="head">
            <div className="remote-heading">
              <h1>{current?.name || (tab === 'projects' ? '工作区' : '最近会话')}</h1>
              {current && (
                <button className="remote-new" disabled={busy} onClick={() => newChat(current.id)}>
                  {remote.canRun(current.id) ? <NotePencil /> : <LockKey />}新建会话
                </button>
              )}
            </div>
            <small>
              <span className={'dot ' + (error ? 'off' : '')} />
              {current && <ProviderIcon provider={current.provider} size={17} />}
              {[
                current ? providerName(current.provider) : '电脑',
                busy ? '同步中' : error ? '同步未完成' : !current && time + ' 同步',
                showThreads ? threads.length + ' 条会话' : projects.length + ' 个工作区',
              ]
                .filter(Boolean)
                .join(' · ')}
            </small>
            <label>
              <MagnifyingGlass />
              <input
                type="search"
                placeholder={showThreads ? '搜索会话标题或分支' : '搜索工作区或目录'}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value)
                  listTop.current = 0
                  list.current?.scrollTo(0, 0)
                }}
              />
            </label>
            {!current && providers.size > 1 && (
              <div role="group" aria-label="按助手筛选" className="assistant-filter">
                {(['all', 'codex', 'dsh'] as const).map((item) => (
                  <button
                    key={item}
                    aria-pressed={assistant === item}
                    onClick={() => {
                      setAssistant(item)
                      listTop.current = 0
                      list.current?.scrollTo(0, 0)
                    }}
                  >
                    {item === 'all' ? (
                      '全部'
                    ) : (
                      <>
                        <ProviderIcon provider={item} size={18} />
                        {providerName(item)}
                      </>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
          {warn}
          <RemoteNotice remote={remote} />
          {taskLink}
          {!current && client && !hidden && (
            <>
              {snapshot.posting && <PublishText key={client.device} client={client} />}
              <PhoneAgentPanel client={client} snapshot={snapshot} occupied={!!remote.active} />
            </>
          )}
          {recent && (
            <div className="recent-tools">
              <select
                aria-label="筛选会话"
                value={recents.tab}
                onChange={(e) => recents.choose(e.target.value, recents.workspace)}
              >
                {['全部', '置顶', '有更新', '进行中', '待审批', '手机参与', '已隐藏'].map(
                  (label) => (
                    <option key={label}>{label}</option>
                  )
                )}
              </select>
              <select
                aria-label="筛选工作区"
                value={recents.workspace}
                onChange={(e) => recents.choose(recents.tab, e.target.value)}
              >
                <option value="">全部工作区</option>
                {snapshot.projects.map((p) => (
                  <option value={p.id} key={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          {snapshot.partial && <small className="partial">部分工作区或会话暂不可读</small>}
          <div className="scroll rows" ref={list}>
            {showThreads
              ? threads.map((t) => {
                  const { pref, status, title, fresh } = threadStatus(t)
                  const key = threadKey(t)
                  const patch = (change: Parameters<typeof recents.update>[1]) => {
                    recents.update(t, change)
                    more('')
                  }
                  return (
                    <div className="recent-line" key={key}>
                      <button className="row" onClick={() => select(t)}>
                        {!current && (
                          <div className="assistant-icon">
                            <ProviderIcon provider={t.provider} label={providerName(t.provider)} />
                          </div>
                        )}
                        <div className="desc">
                          <strong>
                            {recent &&
                              [
                                status,
                                pref.pin && '置顶',
                                fresh && '有更新',
                                remote.draft(t) && '草稿',
                              ]
                                .filter(Boolean)
                                .map((tag) => <em key={String(tag)}>{tag} </em>)}
                            {title}
                          </strong>
                          <small>
                            {current
                              ? t.branch
                              : snapshot.projects.find((p) => p.id === t.project)?.name}
                          </small>
                        </div>
                        <time>{date(t.updated)}</time>
                        <CaretRight />
                      </button>
                      {recent && (
                        <button
                          aria-label={title + ' 的选项'}
                          onClick={() => more(menu === key ? '' : key)}
                        >
                          •••
                        </button>
                      )}
                      {recent && menu === key && (
                        <div className="recent-tools">
                          <button onClick={() => patch({ pin: !pref.pin })}>
                            {pref.pin ? '取消置顶' : '置顶'}
                          </button>
                          <button onClick={() => patch({ read: t.updated })}>标为已读</button>
                          <button
                            onClick={() => {
                              const value = window.prompt('本机重命名，留空恢复原名', title)
                              if (value !== null) {
                                patch({ title: value.trim().slice(0, 100) })
                              }
                            }}
                          >
                            本机重命名
                          </button>
                          <button onClick={() => patch({ hide: !pref.hide })}>
                            {pref.hide ? '恢复' : '仅在最近隐藏'}
                          </button>
                        </div>
                      )}
                    </div>
                  )
                })
              : projects.map((p) => {
                  const items = snapshot.threads.filter((t) => t.project === p.id)
                  return (
                    <button
                      className="row"
                      key={p.id}
                      onClick={() => {
                        projectTop.current = list.current?.scrollTop || 0
                        listTop.current = 0
                        history.pushState({ cowork: true }, '')
                        setProject(p.id)
                        setQuery('')
                      }}
                    >
                      <div className="assistant-icon">
                        <ProviderIcon
                          provider={p.provider}
                          size={24}
                          label={providerName(p.provider)}
                        />
                      </div>
                      <div className="desc">
                        <div className="remote-heading">
                          <strong>{p.name}</strong>
                          {remote.canRun(p.id) && <span>可执行</span>}
                        </div>
                        <small>{items[0]?.title || p.directoryHint}</small>
                      </div>
                      <span>{items.length}</span>
                      <CaretRight />
                    </button>
                  )
                })}
            {(showThreads ? !threads.length : !projects.length) && (
              <p className="empty">{q ? '没有匹配的结果' : '暂无可读会话'}</p>
            )}
          </div>
          {!project && (
            <nav>
              {(snapshot.groups
                ? (['projects', 'recent', 'groups'] as const)
                : (['projects', 'recent'] as const)
              ).map((t) => (
                <button
                  key={t}
                  aria-pressed={tab === t}
                  onClick={() => {
                    setTab(t)
                    setQuery('')
                    listTop.current = 0
                    list.current?.scrollTo(0, 0)
                  }}
                >
                  {t === 'projects' ? (
                    <FolderOpen weight={tab === t ? 'fill' : 'regular'} />
                  ) : (
                    <ChatCircleText weight={tab === t ? 'fill' : 'regular'} />
                  )}
                  {t === 'projects' ? '工作区' : t === 'groups' ? '群聊' : '最近会话'}
                </button>
              ))}
            </nav>
          )}
        </section>
      )}
      {settings && (
        <div className="shade" onClick={() => setSettings(false)}>
          <section
            className="sheet"
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
          >
            <header>
              <h2>设备与账号</h2>
              <button aria-label="关闭" className="icon" onClick={() => setSettings(false)}>
                <X />
              </button>
            </header>
            <p>
              <DeviceMobile />
              统一账号 {client?.account || account}
              {client && ' · 设备 ' + client.device}
            </p>
            <p>
              {providers.size === 1 ? (
                <ProviderIcon
                  provider={snapshot?.projects[0].provider}
                  label={providerName(snapshot?.projects[0].provider)}
                />
              ) : (
                <Laptop />
              )}
              {client && client.label + ' · '}
              {stage?.stage === 'bound'
                ? remote.state?.remote.length
                  ? '已绑定电脑 · ' + remote.state.remote.length + ' 个工作区可执行'
                  : '已绑定电脑 · 只读'
                : '尚未绑定电脑'}
            </p>
            {snapshot && stage?.stage === 'bound' && (
              <small className="assistant-help">
                <ProviderIcon provider="dsh" size={24} />在
                电脑「手机配对」中点「管理执行权限」，可为 DeepSeek Harness
                的工作区选择「仅查看」或「可执行」。保存后点手机上的「同步」。
              </small>
            )}
            {!choose && !pairing && (
              <button className="subtle" disabled={busy || !!remote.active} onClick={chooseMac}>
                <Laptop />
                配对其他电脑
              </button>
            )}
            {stage?.stage === 'bound' && (
              <button
                className="subtle danger"
                disabled={busy}
                onClick={() => {
                  if (confirm('解除后需在电脑上重新批准，确定解除绑定？')) {
                    setSettings(false)
                    void action('unlink')
                  }
                }}
              >
                <LinkBreak />
                解除本机绑定
              </button>
            )}
            <button className="subtle" onClick={() => void signOut()}>
              <SignOut />
              退出 CoWork
            </button>
            <a className="subtle" href={sourceUrl} target="_blank" rel="noreferrer">
              Agents CoWork · AGPL-3.0 · 源代码
            </a>
          </section>
        </div>
      )}
      {install && <Install close={() => setInstall(false)} />}
      {guideProject && !hidden && client && (
        <GrantGuide
          supported={remote.ready}
          project={guideProject.name}
          provider={guideProject.provider}
          close={() => setGuide('')}
          refresh={() => void run((live) => sync(client, live))}
        />
      )}
    </main>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
if ('serviceWorker' in navigator) {
  void navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {})
}
