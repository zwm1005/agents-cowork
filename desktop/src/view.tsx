import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  FolderSimple,
  Plus,
  PencilSimple,
  SlidersHorizontal,
  SidebarSimple,
  DeviceMobile,
  Cpu,
  Tray,
  ClockCounterClockwise,
  MagnifyingGlass,
  ImageSquare,
  At,
  UsersThree,
  UserPlus,
  GearSix,
  CaretRight,
  Bell,
  Desktop,
  LockKey,
  ArrowSquareOut,
  ChatText,
  Robot,
  ListChecks,
  X,
  SignOut,
  Trash,
  ShieldCheck,
} from '@phosphor-icons/react'
import { GroupAgents, type JoinPick } from './forum/projects'
import { ForumPicker, PublicMessage, keyOf, useArchive as useForumArchive } from './forum/picker'
import { historyKey, type ForumCommand, type ForumView } from './forum/wire'
import { DshPicker } from './dsh-picker'
import { AutoClient } from './auto-client'
import { services, sourceUrl } from './services'
import { useUpdates } from './updates/view'
import { AccountButton, ServiceSettings, useServiceAccount } from './service-account'
import type { Tab } from './agents/settings-shared'
import { AgentManager, openAgentManager, closeAgentManager } from './agents/settings'
import { AgentActivity, useWork } from './tasks/work-view'
import { directRequest } from './tasks/intake'
import { useArchive } from './archive-client'
import { checkInvitation, Group, type GroupInfo } from './group'
import type { RoomCard, SavedRoom } from './protocol'
import { nickname, groupTitle } from './protocol'
import { completionOutcome } from './reception'
import { suggestIntent } from './intent'
import type { Outgoing } from './dispatch'
import type { Registration } from './dispatch'
import {
  type Session,
  type Frame,
  type Profile,
  type Item,
  type Network,
  type GrantFailure,
  grantErrors,
  cleanID,
  configSchema,
  defaults,
  officialNetwork,
} from './protocol'
import { ConnectionDiagnosis } from './diagnosis'
import { Outbox, waiting } from './outbox'
import type { RuntimeStatus, Arrival } from './protocol'
import './view.css'
import { AgentAvatar, GroupAvatar } from './avatars'
import { GroupPanel, Avatar, type Panel } from './group-panel'
import { MessageContent, MessageImage } from './message-content'
import { MessageMeta, ReplyCard, timeline } from './message-timeline'
import { clarificationPrefix, needsInput, replyBody } from './conversation'
import { PhonePairing } from './pwa/phone-pairing'
import './workspace.css'

function WorkspaceLink({
  icon: Icon,
  label,
  active,
  count,
  hint,
  onClick,
}: {
  icon: typeof Cpu
  label: string
  active: boolean
  count?: number
  hint?: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className="workspace-link"
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      title={hint ? label + ' · ' + hint : label}
      onClick={onClick}
    >
      <Icon size={19} />
      <span>{label}</span>
      {!!count && (
        <b className="workspace-count" aria-label={count + ' 条待处理'}>
          {count > 99 ? '99+' : count}
        </b>
      )}
    </button>
  )
}
function Logo() {
  return <img className="logo" src="./mark.svg" alt="" />
}
function PresenceDot({ online }: { online: boolean }) {
  return <i aria-hidden="true" className={'presence-dot' + (online ? ' online' : '')} />
}
function SettingSwitch({
  label,
  checked,
  disabled,
  change,
}: {
  label: string
  checked: boolean
  disabled?: boolean
  change: (checked: boolean) => void
}) {
  return (
    <label className="auto-room">
      <span>{label}</span>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => change(e.target.checked)}
      />
    </label>
  )
}
const hintNames = { chat: '聊天', question: '可能是提问', task: '可能需要处理', unclear: '待判断' }
const intentNames = { chat: '聊天', question: '提问', task: '待办', unclear: '待澄清' }
const idle: Session = { phase: 'offline', info: '' }
import { useLanguage, chooseLanguage, label as uiText, type Language } from './language'
const desktop = window.desk
const readable = (s: string) => s.split(/[\\/]/).slice(-2).join('/')
type RoomRuntime = {
  group: Group
  receipts?: Map<string, Set<string>>
  supportsQuestions?: boolean
  forum?: ForumView
  links?: string
  worker: AutoClient
  outbox: Outbox
  items: Item[]
  roomId?: string
  info?: GroupInfo
  closed: boolean
  loaded: boolean
}
function App({
  initial,
  version,
  net,
  relayWarning,
  codexApp,
  windowsCodex,
  openPhone,
}: {
  version: string
  initial: Profile
  net: Network
  relayWarning?: string
  windowsCodex?: boolean
  codexApp?: string | null
  openPhone?: boolean
}) {
  const windows = windowsCodex !== undefined
  const harnessOnly = windowsCodex === false
  const profile = initial
  const language = useLanguage()
  const [config, setConfig] = useState(net)
  const [relayNote, setRelayNote] = useState(relayWarning)
  const [selfHostedWarning, setSelfHostedWarning] = useState<string>()
  const [edit, setEdit] = useState(net)
  const connectionFields = useRef<HTMLDetailsElement>(null)
  const [s, setState] = useState<Session>(idle)
  const [modal, setModal] = useState<
    '' | 'rename' | 'net' | 'answer' | 'end' | 'group' | 'forget' | 'automatic'
  >('')
  const [title, setTitle] = useState('')
  const [newName, setNewName] = useState('')
  const [note, setNote] = useState('')
  const [notice, setNotice] = useState('')
  const [arrival, setArrival] = useState<Arrival>()
  useEffect(() => {
    if (!arrival) {
      return
    }
    const timer = window.setTimeout(() => setArrival(undefined), 5500)
    return () => window.clearTimeout(timer)
  }, [arrival])
  const [panel, setPanel] = useState<Panel | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const searchBox = useRef<HTMLInputElement>(null)
  const [filter, setFilter] = useState('')
  const [limit, setLimit] = useState(100)
  const [follow, setFollow] = useState<Item>()
  const draft = useRef<{ body: string; image?: string } | undefined>(undefined)
  const [ask, setAsk] = useState(false)
  const updates = useUpdates(desktop, version)
  const [runtime, setRuntime] = useState<RuntimeStatus>()
  const [unread, setUnread] = useState(0)
  const [roomUnread, setRoomUnread] = useState<Record<string, number>>({})
  const visible = useRef(document.hasFocus())
  const historyRoom = useRef('')
  const outbox = useRef<Outbox | null>(null)
  const [items, setItems] = useState<Item[]>([])
  const { byId, continued } = useMemo(() => {
    const byId = new Map(items.map((item) => [item.id, item]))
    const continued = new Map<string, string>()
    for (const item of items) {
      if (item.type === 'task' && item.replyTo && !item.cancelled) {
        continued.set(item.replyTo, item.id)
      }
    }
    return { byId, continued }
  }, [items])
  const [target, setTarget] = useState<Item>()
  const [body, setBody] = useState('')
  const [assignment, assign] = useState<string>()
  const [onlyPrivate, setOnlyPrivate] = useState(false)
  const [report, setReport] = useState('')
  const [history, setHistory] = useState(false)
  const [busy, setBusy] = useState(false)
  const worker = useRef<AutoClient | null>(null)
  const [paused, setPaused] = useState(false)
  const dispatchEnabled = useRef(false)
  function applyPolicy(card: RoomCard, enabled = dispatchEnabled.current) {
    dispatchEnabled.current = enabled
    const codex = enabled && !harnessOnly
    if (activeRuntime.current?.roomId === card.id) {
      setPaused(!codex)
    }
    connected.current
      .get(card.id)
      ?.worker.groupPolicy(
        card.id,
        card.mode === 'read' && !card.personal && codex ? card.allowed : [],
        card.revision
      )
  }
  const [harness, setHarness] = useState(false)
  const [joinPicks, pickMembers] = useState<JoinPick[]>([])

  const [personal, setPersonal] = useState(false)
  const [workdir, setWorkdir] = useState('')
  const [image, setImage] = useState<string>()
  const [loadingImage, setLoadingImage] = useState(false)
  const filePicker = useRef<HTMLInputElement>(null)
  const [grantFailure, setGrantFailure] = useState<GrantFailure>()
  const [preferred, setPreferred] = useState(codexApp)
  const group = useRef<Group | null>(null)
  const connected = useRef(new Map<string, RoomRuntime>())
  const activeRuntime = useRef<RoomRuntime | null>(null)
  const [room, setRoom] = useState<GroupInfo>()
  const [recipientMenu, recipients] = useState(false)
  useEffect(() => {
    pickMembers([])
    recipients(false)
  }, [room?.roomId, panel, modal])
  const [directory, showDirectory] = useState<ForumView>()
  const [picker, showPicker] = useState(false)
  const [targets, chooseAgents] = useState<string[]>([])
  const [question, composeQuestion] = useState('')
  const [publishing, setPublishing] = useState(false)
  const archive = useForumArchive(
    directory && directory.room === room?.roomId ? directory : undefined,
    filter
  )
  const board = archive.data
  const references = useRef(new Map<string, string>())
  const drafts = useRef(new Map<string, string>())
  const [forward, setForward] = useState<{ from: string; text: string }>()
  const draftKey = (keys: string[]) =>
    JSON.stringify([board?.room, ...keys.map((key) => historyKey(board, key)).sort()])
  const historyTargets = new Set(targets.map((key) => historyKey(board, key)))
  const asking = targets.length > 0
  function writeDraft(value: string) {
    const map = drafts.current
    const key = draftKey(targets)
    map.delete(key)
    if (!value.startsWith(references.current.get(key) ?? '')) {
      references.current.delete(key)
    }
    if (value) {
      map.set(key, value)
    }
    if (map.size > 128) {
      const oldest = map.keys().next().value!
      references.current.delete(oldest)
      map.delete(oldest)
    }
    composeQuestion(value)
  }
  function pickAgents(keys: string[], quote?: string) {
    if (follow || loadingImage || publishing || image) {
      flash('请先完成追问或处理截图')
      return
    }
    const key = draftKey(keys)
    let next = drafts.current.get(key) ?? ''
    if (quote) {
      if (
        next &&
        next !== quote &&
        !window.confirm('替换所选 Agent 的现有草稿？取消会保留原文。')
      ) {
        return
      }
      next = quote
      references.current.set(key, quote)
      drafts.current.set(key, next)
    }
    recipients(false)
    chooseAgents(keys)
    composeQuestion(next)
    showPicker(false)
    setForward(undefined)
    composer.current?.focus()
  }
  const reference = references.current.get(draftKey(targets))
  const chosen = board?.agents.filter((a) => a.enabled && targets.includes(keyOf(a))) ?? []
  const canAsk =
    board &&
    !board.paused &&
    chosen.length === targets.length &&
    chosen.every((a) => a.device !== board.self || a.ready)
  const memberName = (device: string) =>
    room?.members.find((m) => m.device === device)?.name ?? device
  function clearSelection() {
    setForward(undefined)
    showPicker(false)
    chooseAgents([])
    composeQuestion('')
  }
  async function applyForum(runtime: RoomRuntime, cmd: ForumCommand) {
    const { view, error } = await desktop.forum(cmd)
    if (!error && !view && (cmd.op === 'sync' || cmd.op === 'receive')) {
      return
    }
    if (error || !view) {
      throw Error(error || '无法读取群内问答')
    }
    if (runtime.closed || runtime.roomId !== view.room) {
      return
    }
    runtime.forum = view
    if (activeRuntime.current === runtime) {
      showDirectory(view)
    }
  }
  function refreshForum(runtime: RoomRuntime, force = false, poll = false) {
    const id = runtime.roomId
    if (
      !id ||
      !runtime.supportsQuestions ||
      !runtime.loaded ||
      runtime.closed ||
      !desktop.forum ||
      !runtime.info?.ready
    ) {
      return
    }
    const peers = runtime.group.forumPeers()
    const key = peers.map((p) => runtime.group.channel(p)).join(',')
    if (force || key !== runtime.links) {
      const same = runtime.links === key && !!runtime.forum
      runtime.links = key
      void applyForum(runtime, { op: 'sync', room: id, peers, poll: poll && same }).catch(() => {
        runtime.links = undefined
      })
    }
  }
  const [jumpTo, setJumpTo] = useState('')
  function jumpToMessage(id: string) {
    setFilter('')
    setLimit(list.current.length * 2)
    pinned.current = false
    setJumpTo(id)
  }
  const allRows = useMemo(
    () =>
      timeline(
        items.map((item) => {
          const peer = item.peer && room?.members.find((m) => m.device === item.peer)
          return peer && peer.name !== item.peerName ? { ...item, peerName: peer.name } : item
        }),
        board?.personal && asking
          ? {
              ...board,
              posts: board.posts.filter((p) =>
                p.kind === 'question'
                  ? p.to.some((a) => historyTargets.has(historyKey(board, a.device + '.' + a.ref)))
                  : historyTargets.has(historyKey(board, p.by + '.' + p.ref))
              ),
            }
          : board
      ),
    [items, room?.members, board, targets, asking]
  )
  const rows = useMemo(() => {
    const query = filter.trim().toLowerCase()
    if (!query) {
      return allRows.slice(-limit)
    }
    return allRows.filter(({ item, reply }) =>
      [item.peerName, item.id, reply ? item.result : item.text].some((v) =>
        v?.toLowerCase().includes(query)
      )
    )
  }, [allRows, filter, limit])
  const pending = useMemo(() => items.filter(waiting), [items])
  const archiveStatus = useArchive(desktop, room, items)
  // 官方信令与任务中心独立部署。未启用任务中心时也不轮询或显示离线提示。
  const workEnabled = !config.official || !!services.tasks
  const work = useWork(desktop, room?.ready && workEnabled ? room.roomId : undefined, items)
  const [agentTab, setAgentTab] = useState<Tab>()
  const [approvalCount, setApprovalCount] = useState(0)
  const [pairCount, setPairCount] = useState(0)
  const [deviceTarget, setDeviceTarget] = useState<HTMLDivElement | null>(null)
  const [phoneButtonTarget, setPhoneButtonTarget] = useState<HTMLDivElement | null>(null)
  const [compact, setCompact] = useState(false)
  const pairingAvailable = windows || codexApp !== undefined
  const chatShown = !agentTab && !work.opened
  const chatVisible = useRef(true)
  useLayoutEffect(() => {
    chatVisible.current = chatShown
    if (chatShown && visible.current) {
      setUnread(0)
    }
    if (!chatShown) {
      setPanel(null)
    }
  }, [chatShown])
  function showChat() {
    closeAgentManager()
    if (work.opened) {
      work.close()
    }
  }
  useLayoutEffect(() => {
    if (jumpTo) {
      if (!chatShown) {
        showChat()
        return
      }
      const node = document.getElementById(jumpTo)
      node?.focus({ preventScroll: true })
      node?.scrollIntoView({ block: 'center' })
      setJumpTo('')
    }
  }, [jumpTo, chatShown])
  function changeAgentTab(next?: Tab) {
    setAgentTab(next)
    if (next && work.opened) {
      work.close()
    }
  }
  const [saved, setSaved] = useState<RoomCard[]>([])
  const [forget, setForget] = useState<RoomCard>()
  const [storageError, setStorageError] = useState(false)
  const [loadingRooms, setLoadingRooms] = useState(true)
  useEffect(() => {
    // 仅在本机群列表加载结束、主界面完成渲染后确认试运行。离线也能成功启动。
    if (!loadingRooms) {
      void desktop.launchReady().catch(reportLaunchFailure)
    }
  }, [loadingRooms])
  const currentRoom = saved.find((row) => row.id === room?.roomId)
  const savedWorkdir = currentRoom?.workdir ?? currentRoom?.root ?? ''
  useEffect(() => {
    desktop.activity({
      title: currentRoom?.title ?? '暂离',
      online: room?.members.filter((m) => m.online).length ?? 0,
      pending: pending.length,
      unread,
    })
  }, [room, currentRoom, pending, unread])
  function openAutomatic(path = savedWorkdir) {
    if (!currentRoom) {
      return
    }
    setWorkdir(path)
    setHarness(currentRoom.harness ?? false)
    dialog('automatic')
  }
  async function chooseWorkdir(fromSidebar = false) {
    if (busy || !currentRoom) {
      return
    }
    setBusy(true)
    try {
      const path = await desktop.chooseWorkdir()
      if (!path || group.current?.roomId !== currentRoom.id) {
        return
      }
      if (fromSidebar) {
        openAutomatic(path)
      } else {
        setGrantFailure(undefined)
        setWorkdir(path)
      }
    } catch {
      if (fromSidebar) {
        flash(grantErrors.project)
      } else {
        setGrantFailure('project')
      }
    } finally {
      setBusy(false)
    }
  }
  useEffect(
    () =>
      desktop.onAgentChange?.(() => {
        void desktop
          .roomList()
          .then((rows) => {
            setSaved(rows)
            for (const card of rows) {
              applyPolicy(card)
            }
          })
          .catch(() => setStorageError(true))
      }),
    []
  )
  async function reloadRooms(auto = false) {
    try {
      const rows = await desktop.roomList()
      setStorageError(false)
      setSaved(rows)
      if (auto) {
        const selected = rows.find((r) => r.selected && r.auto) ?? rows.find((r) => r.auto)
        if (selected) {
          await resume(selected)
        }
        for (const card of rows) {
          if (card.auto && card.id !== selected?.id) {
            void resume(card, false)
          }
        }
      }
    } catch {
      setStorageError(true)
    } finally {
      setLoadingRooms(false)
    }
  }
  async function selectRoom(runtime: RoomRuntime, record: SavedRoom) {
    if (activeRuntime.current === runtime) {
      return
    }
    activeRuntime.current = runtime
    group.current = runtime.group
    worker.current = runtime.worker
    outbox.current = runtime.outbox
    historyRoom.current = runtime.roomId ?? record.id
    list.current = runtime.items
    setItems(runtime.items)
    setRoom(runtime.info)
    clearSelection()
    showDirectory(runtime.forum)
    setHistory(false)
    setBody('')
    assign(undefined)
    setOnlyPrivate(false)
    setImage(undefined)
    setFollow(undefined)
    setFilter('')
    setUnread(0)
    setRoomUnread((previous) => ({ ...previous, [record.id]: 0 }))
    setPanel(null)
    setState(
      runtime.info?.ready
        ? {
            phase: 'ready',
            info: '',
          }
        : { phase: 'connecting', info: runtime.info?.notice ?? '正在恢复群连接' }
    )
    if (runtime.loaded) {
      setSaved(await desktop.roomSave(record, true))
    }
  }
  async function resume(card: RoomCard, select = true) {
    if (select && busy) {
      return
    }
    if (select) {
      setBusy(true)
    }
    try {
      const record = await desktop.roomRead(card.id)
      const existing = connected.current.get(card.id)
      if (existing && !existing.closed) {
        if (select) {
          await selectRoom(existing, record)
        }
      } else {
        startGroup(card.owner, record, select)
      }
    } catch {
      if (select) {
        setState({ phase: 'offline', info: '无法恢复群身份，请检查系统密钥存储' })
      }
    } finally {
      if (select) {
        setBusy(false)
      }
    }
  }
  async function toggleAuto(card: RoomCard) {
    if (busy) {
      return
    }
    setBusy(true)
    setSaved((old) => old.map((r) => ({ ...r, auto: r.id === card.id && !card.auto })))
    try {
      setSaved(await desktop.roomAuto(card.id, !card.auto))
      flash(card.auto ? '已关闭自动加入，仍可免码进入' : '下次打开将自动加入该群')
    } catch {
      setSaved(saved)
      flash('未能保存自动加入设置')
    } finally {
      setBusy(false)
    }
  }
  const [alias, setAlias] = useState(() => localStorage.getItem('tandem.alias') || '')
  const [pin, setPin] = useState('')
  type GroupAction = 'menu' | 'create' | 'join'
  const [groupStep, setGroupStep] = useState<GroupAction | 'verify' | 'name'>('menu')
  const [loginForInvite, setLoginForInvite] = useState(false)
  const codeComplete = /^\d{8}$/.test(pin)
  const askForPin = groupStep === 'join' || groupStep === 'verify'
  const choosingGroup = modal === 'group' && groupStep === 'menu'
  useEffect(() => {
    if (modal !== 'group' || groupStep !== 'verify') {
      return
    }
    return checkInvitation(
      config,
      pin,
      () => {
        setAlias('')
        setGroupStep('name')
      },
      (message, needsLogin) => {
        setLoginForInvite(!!needsLogin)
        setNote(message)
        setGroupStep('join')
      }
    )
  }, [modal, groupStep, config, pin])
  const pendingJoin = useRef<{ code: string; until: number } | undefined>(undefined)
  const composer = useRef<HTMLTextAreaElement>(null)
  const list = useRef<Item[]>([])
  const [registration, setRegistration] = useState<Registration>()
  const [autoDispatch, setAutoDispatch] = useState(false)
  useEffect(() => {
    if (modal !== 'net') {
      return
    }
    let cancelled = false
    void desktop
      .runtime()
      .then((info) => {
        if (!cancelled) {
          setRuntime(info)
        }
      })
      .catch(() => setNote('无法读取本机运行设置'))
    void desktop
      .dispatchInfo()
      .then((info) => {
        if (!cancelled) {
          setRegistration(info)
          setAutoDispatch(info.mode === 'on')
        }
      })
      .catch(() => {
        if (!cancelled) {
          setNote('无法读取 Codex 配置，仍可保存设置。')
        }
      })
    return () => {
      cancelled = true
    }
  }, [modal])
  const timer = useRef(0)
  const feed = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const [showLatest, setShowLatest] = useState(false)
  function latest() {
    pinned.current = true
    setShowLatest(false)
    if (feed.current) {
      feed.current.scrollTop = feed.current.scrollHeight
    }
  }
  const live = s.phase === 'ready'
  const offline = s.phase === 'offline'
  const active = live || history
  const project = currentRoom?.project ?? 'orders-demo'
  function enter(card?: RoomCard, action: GroupAction = 'menu') {
    showChat()
    if (busy || (card && currentRoom?.id === card.id)) {
      return
    }
    if (card) {
      void resume(card)
    } else {
      setGroupStep(action)
      dialog('group')
    }
  }
  function editProfile() {
    if (currentRoom) {
      dialog('rename')
      setNewName(currentRoom.name)
      setTitle(currentRoom.title)
    }
  }
  function flash(v: string) {
    clearTimeout(timer.current)
    setNotice(v)
    timer.current = window.setTimeout(() => setNotice(''), 3200)
  }
  const serviceLocked = !offline || connected.current.size > 0
  const account = useServiceAccount(
    !!config.official,
    modal === 'net',
    !!room?.members.some((member) => !member.me && member.reachable),
    () => {
      for (const runtime of connected.current.values()) {
        runtime.group.recover(true)
      }
      const pending = pendingJoin.current
      pendingJoin.current = undefined
      if (s.needsLogin && pending && pending.until > Date.now() && offline && !modal && !busy) {
        startGroup(false, undefined, true, pending.code)
      }
    },
    flash
  )
  async function chooseService(official: boolean) {
    if (serviceLocked || account.pending || busy || official === !!edit.official) {
      return
    }
    setNote('')
    setSelfHostedWarning(undefined)
    if (official === !!config.official) {
      setEdit(config)
    } else if (official) {
      setEdit(officialNetwork(edit.relayOnly))
    } else {
      setBusy(true)
      try {
        const { selfHosted } = await desktop.settings(true)
        setEdit(selfHosted?.net ?? { ...defaults, relayOnly: edit.relayOnly })
        setSelfHostedWarning(selfHosted?.warning)
      } catch {
        setNote('无法读取原自建配置，请检查系统安全存储')
        return
      } finally {
        setBusy(false)
      }
    }
    if (connectionFields.current) {
      connectionFields.current.open = !official
    }
  }
  function dialog(mode: typeof modal, t?: Item) {
    if (mode === 'group') {
      setPersonal(false)
      pendingJoin.current = undefined
      setAlias(localStorage.getItem('tandem.alias') || '')
    }
    if (mode === 'net' && modal !== 'net') {
      // 首次绘制时就清掉已取消的设置，避免短暂显示上一次未保存的选择。
      setRegistration(undefined)
      setRuntime(undefined)
    }
    setModal(mode)
    setGrantFailure(undefined)
    setTarget(t)
    setNote('')
    setPin('')
    setLoginForInvite(false)
    setTitle('')
    setEdit(config)
    setSelfHostedWarning(undefined)
    setReport('')
    setAsk(false)
  }
  const openSettings = useRef(dialog)
  openSettings.current = dialog
  function updateRuntime(runtime: RoomRuntime, fn: (items: Item[]) => Item[], transient = false) {
    if (runtime.closed) {
      return
    }
    const old = runtime.items
    const next = fn(old)
    const changes = next.filter((row, i) => row !== old[i])
    if (
      !transient &&
      changes.length &&
      runtime.roomId &&
      !desktop.persist(runtime.roomId, changes)
    ) {
      if (activeRuntime.current === runtime) {
        flash('消息未能保存，已暂停本次发送或确认。请检查磁盘及系统密钥存储。')
      }
      throw Error('无法保存消息')
    }
    runtime.items = next
    if (activeRuntime.current === runtime) {
      list.current = next
      setItems(next)
    }
  }
  function update(fn: (items: Item[]) => Item[]) {
    if (activeRuntime.current) {
      updateRuntime(activeRuntime.current, fn)
      return
    }
    const old = list.current
    const next = fn(old)
    const changes = next.filter((row, i) => row !== old[i])
    if (changes.length && historyRoom.current && !desktop.persist(historyRoom.current, changes)) {
      flash('消息未能保存，已暂停本次发送或确认。请检查磁盘及系统密钥存储。')
      throw Error('无法保存消息')
    }
    list.current = next
    setItems(next)
  }
  function stamp(peer?: string) {
    const room = group.current
    return peer && room ? { peer, channel: room.channel(peer), peerName: room.label(peer) } : {}
  }
  function send(frame: Frame, peer?: string) {
    if (!group.current || !peer) {
      throw Error('尚未连接收件人')
    }
    group.current.send(peer, frame)
  }
  function result(id: string, text: string, observation?: Item['localOutcome']) {
    const original = list.current.find((i) => i.id === id && i.type === 'task' && !i.mine)
    if (!original || original.result) {
      return
    }
    if (!original.peer || !worker.current) {
      throw Error('尚未进入协作群')
    }
    worker.current.manual(id, original.peer, text, observation)
  }
  function receive(runtime: RoomRuntime, m: Frame, peer?: string) {
    if (
      !runtime.closed &&
      runtime.loaded &&
      runtime.roomId &&
      peer &&
      m.type === 'group' &&
      m.event.kind === 'forum'
    ) {
      void applyForum(runtime, {
        op: 'receive',
        room: runtime.roomId,
        peer,
        data: m.event.data,
      }).catch(() => {})
      return
    }
    if (runtime.closed || m.type === 'group' || m.type === 'bye' || m.type === 'intro') {
      return
    }
    const rows = runtime.items
    const patch = (fn: (items: Item[]) => Item[]) => updateRuntime(runtime, fn)
    const sendBack = (frame: Frame) => {
      if (peer) {
        runtime.group.send(peer, frame)
      }
    }
    const prev = rows.find((i) => i.id === m.id)
    if (
      peer &&
      prev?.mine &&
      prev.type === 'chat' &&
      !prev.peer &&
      m.type === 'ack' &&
      m.for === 'chat' &&
      prev.project === m.project
    ) {
      const waiting = runtime.receipts?.get(prev.id)
      if (waiting?.delete(peer) && waiting.size === 0) {
        runtime.receipts?.delete(prev.id)
        patch((rows) => rows.map((row) => (row === prev ? { ...row, ack: true } : row)))
      }
      return
    }
    if (prev && peer) {
      if (prev.peer !== peer) {
        return
      }
      if (prev.project !== m.project) {
        return
      }
    }
    if (m.type === 'activity') {
      if (
        peer &&
        prev?.mine &&
        prev.type === 'task' &&
        !prev.sample &&
        !prev.cancelled &&
        !prev.result
      ) {
        updateRuntime(
          runtime,
          (a) =>
            a.map((item) =>
              item === prev
                ? { ...item, progress: { ...m.progress, receivedAt: Date.now() } }
                : item
            ),
          true
        )
      }
      return
    }
    if (m.type === 'ack') {
      if (!prev) {
        return
      }
      patch((a) =>
        a.map((i) =>
          i.id !== m.id
            ? i
            : m.for === i.type && i.mine
              ? { ...i, ack: true, queued: false, restored: false, autoNote: undefined }
              : m.for === 'result' && !i.mine && i.result
                ? { ...i, reported: true, restored: false }
                : i
        )
      )
      if (m.for === 'result' && !prev.mine && prev.result) {
        runtime.worker.delivered(m.id)
      } else if (m.for === 'task' && prev.mine) {
        runtime.outbox.done(m.id)
      }
      return
    }
    if (m.type === 'accepted') {
      if (prev?.mine && prev.type === 'task' && !prev.sample && !prev.result && !prev.accepted) {
        patch((a) =>
          a.map((i) =>
            i === prev ? { ...i, accepted: true, ack: true, queued: false, restored: false } : i
          )
        )
      }
      return
    }
    if (m.type === 'result') {
      if (!prev?.mine || prev.type !== 'task') {
        return
      }
      if (prev.result) {
        if (prev.result === m.text) {
          sendBack({ type: 'ack', for: 'result', id: m.id, project: m.project })
        }
        return
      }
      patch((a) =>
        a.map((i) =>
          i.id === m.id
            ? {
                ...i,
                result: m.text,
                resultAt: Date.now(),
                ack: true,
                queued: false,
                restored: false,
              }
            : i
        )
      )
      runtime.outbox.done(m.id)
    } else {
      if (prev) {
        if (
          !prev.mine &&
          prev.type === 'task' &&
          m.type === 'task' &&
          prev.text === m.text &&
          prev.image === m.image &&
          prev.replyTo === m.replyTo
        ) {
          sendBack({ type: 'ack', for: 'task', project: m.project, id: m.id })
        }
        return
      }
      if (
        m.type === 'task' &&
        m.replyTo &&
        !rows.some(
          (row) =>
            row.type === 'task' &&
            !row.mine &&
            row.peer === peer &&
            row.id === m.replyTo &&
            row.result
        )
      ) {
        return
      }
      if (m.type === 'task' && m.sample && m.project !== 'orders-demo') {
        return
      }
      const hint = m.type === 'task' && !m.sample ? suggestIntent(m.text) : undefined
      patch((a) => [
        ...a,
        {
          ...m,
          ...(peer
            ? {
                peer,
                channel: runtime.group.channel(peer),
                peerName: runtime.group.label(peer),
              }
            : {}),
          hint,
          mine: false,
          at: Date.now(),
        },
      ])
      if (peer && m.type === 'task' && !m.sample) {
        void runtime.worker.receive(m.id, peer, m.text, m.image, m.replyTo)
      }
    }
    if (activeRuntime.current === runtime && (!visible.current || !chatVisible.current)) {
      setUnread((n) => n + 1)
    } else if (activeRuntime.current !== runtime && runtime.roomId) {
      setRoomUnread((previous) => ({
        ...previous,
        [runtime.roomId!]: (previous[runtime.roomId!] ?? 0) + 1,
      }))
    }
    sendBack({ type: 'ack', for: m.type, project: m.project, id: m.id })
  }
  function startGroup(host: boolean, record?: SavedRoom, select = true, invite = pin) {
    if (record && connected.current.has(record.id)) {
      return
    }
    const storedName = record?.directory.entries.find((e) => e.device === profile.device)?.name
    const name = nickname.safeParse(storedName ?? alias.normalize('NFKC'))
    if (!name.success) {
      setNote('昵称限 1 至 16 个汉字、字母、数字、短横线或下划线')
      return
    }
    if (!host && !record && invite.length !== 8) {
      setNote('请填写 8 位群码')
      return
    }
    if (host && !record && title.trim() && !groupTitle.safeParse(title).success) {
      setNote('群聊名称最多 32 个字，不能包含控制字符')
      return
    }
    if (!record) {
      localStorage.setItem('tandem.alias', name.data)
    }
    if (select) {
      dialog('')
      setImage(undefined)
      setBody('')
      assign(undefined)
      setOnlyPrivate(false)
      setHistory(false)
      historyRoom.current = ''
      setLimit(100)
      setFollow(undefined)
      draft.current = undefined
      setFilter('')
      setUnread(0)
      setPanel(null)
      list.current = []
      setItems([])
      setRoom(undefined)
      setState({ phase: 'connecting', info: '正在连接协作群' })
    }
    let runtime!: RoomRuntime
    const g = new Group(
      config,
      record?.project ?? 'orders-demo',
      profile.device,
      name.data,
      host,
      (next) => {
        if (runtime.closed) {
          return
        }
        runtime.info = next
        refreshForum(runtime)
        runtime.worker.flush()
        runtime.outbox.flush(runtime.items)
        if (activeRuntime.current === runtime) {
          setRoom(next)
          setState(
            next.ready
              ? {
                  phase: 'ready',
                  info: '',
                }
              : { phase: 'connecting', info: next.notice, verify: next.verify }
          )
        }
      },
      (reason, needsLogin) => {
        runtime.closed = true
        runtime.worker.stop()
        if (runtime.roomId && connected.current.get(runtime.roomId) === runtime) {
          connected.current.delete(runtime.roomId)
          void desktop.reset(runtime.roomId)
        }
        if (activeRuntime.current === runtime) {
          activeRuntime.current = null
          worker.current = null
          outbox.current = null
          historyRoom.current = ''
          group.current = null
          setRoom(undefined)
          setModal('')
          if (needsLogin && !record && !host) {
            pendingJoin.current = { code: invite, until: Date.now() + 120000 }
          }
          setState({ phase: 'offline', info: reason, needsLogin })
          setHistory(runtime.items.length > 0)
        }
      },
      (m, peer) => receive(runtime, m, peer),
      desktop.mcpState,
      async (data, activate) => {
        let cards = await desktop.roomSave(data, activate && activeRuntime.current === runtime)
        if (runtime.closed) {
          return
        }
        runtime.roomId = data.id
        connected.current.set(data.id, runtime)
        let card = cards.find((c) => c.id === data.id)!
        if (!runtime.loaded) {
          const [info, records] = await Promise.all([
            desktop.dispatchInfo(),
            desktop.readHistory(data.id),
          ])
          // 读历史时可能在群工具页面改了配置，不能恢复过期版本。
          cards = await desktop.roomList()
          const latestCard = cards.find((c) => c.id === data.id)
          if (!latestCard) {
            return
          }
          card = latestCard
          if (runtime.closed) {
            return
          }
          runtime.loaded = true
          if (!record && host && joinPicks.length && card.revision) {
            void desktop
              .projects({ op: 'join', room: data.id, revision: card.revision, projects: joinPicks })
              .then((r) => {
                if (r.error) {
                  flash('群已创建，Agent 未加入。' + r.error)
                }
              })
              .catch(() => flash('群已创建，请在群成员中核对 Agent。'))
          }
          runtime.items = records
          runtime.worker.restore(records)
          applyPolicy(card, info.mode === 'on')
          if (activeRuntime.current === runtime) {
            historyRoom.current = data.id
            list.current = records
            setItems(records)
            if (
              card.mode !== 'off' &&
              info.mode !== 'on' &&
              !harnessOnly &&
              !(card.mode === 'local' && card.harness)
            ) {
              flash(
                info.mode === 'conflict'
                  ? 'MCP 配置冲突，请检查「设置」'
                  : 'MCP 未启用，可在「设置」中恢复'
              )
            }
          }
        } else {
          applyPolicy(card)
        }
        runtime.supportsQuestions = !!card.mode
        if (runtime.supportsQuestions) {
          refreshForum(runtime, true)
        }
        setSaved(cards)
        setStorageError(false)
      },
      !record && host ? title.trim() || (personal ? '个人群' : '协作群') : undefined
    )
    runtime = {
      group: g,
      worker: new AutoClient(desktop, g, (fn) => updateRuntime(runtime, fn)),
      outbox: new Outbox(g, (id, data) =>
        updateRuntime(runtime, (rows) =>
          rows.map((row) => (row.id === id ? { ...row, ...data } : row))
        )
      ),
      items: [],
      roomId: record?.id,
      closed: false,
      loaded: false,
    }
    if (record) {
      connected.current.set(record.id, runtime)
    }
    if (select) {
      clearSelection()
      showDirectory(undefined)
      activeRuntime.current = runtime
      group.current = g
      worker.current = runtime.worker
      outbox.current = runtime.outbox
    }
    void g
      .start(host ? undefined : invite, record, host && personal ? 'personal' : 'team')
      .catch(() => g.close('无法恢复或保存群身份，请检查系统密钥存储'))
  }
  useEffect(() => {
    const reconnect = () => {
      for (const runtime of connected.current.values()) {
        runtime.group.recover()
      }
    }
    const offNetwork = desktop.onNetwork(reconnect)
    const offSettings = desktop.onSettings((action) => openSettings.current(action))
    const stopForum = desktop.onForum?.(({ room, peer, data }) => {
      const runtime = connected.current.get(room)
      if (!runtime?.loaded || runtime.closed) {
        return
      }
      if (peer && data) {
        runtime.group.publish(peer, data)
      } else {
        void applyForum(runtime, { op: 'view', room }).catch(() => {})
      }
    })
    const stopPosts = desktop.onAnnouncement?.(({ room, id, body }) => {
      const runtime = connected.current.get(room)
      if (!runtime?.loaded || runtime.closed || !runtime.info?.ready) {
        return 'noPeers'
      }
      if (runtime.items.some((row) => row.id === id)) {
        return 'uncertain'
      }
      const message = { type: 'chat' as const, id, text: body, project: runtime.group.project }
      const online = runtime.info.members.filter((m) => !m.me && m.online)
      let count = 0
      for (const member of online) {
        try {
          runtime.group.send(member.device, message)
          count++
        } catch {}
      }
      if (!count) {
        return 'noPeers'
      }
      try {
        updateRuntime(runtime, (items) => [
          ...items,
          { ...message, fromMobile: true, mine: true, at: Date.now() },
        ])
      } catch {
        return 'uncertain'
      }
      return count === online.length ? 'published' : 'some'
    })
    const offArrival = desktop.onArrival((message, jump) => {
      const runtime = connected.current.get(message.room)
      if (!runtime) {
        return
      }
      if (jump) {
        setArrival(undefined)
        if (activeRuntime.current === runtime) {
          jumpToMessage(message.key)
        } else {
          void desktop.roomRead(message.room).then(async (record) => {
            await selectRoom(runtime, record)
            jumpToMessage(message.key)
          })
        }
      } else if (activeRuntime.current === runtime) {
        setArrival(message)
      }
    })
    const offVisible = desktop.onVisibility((shown) => {
      visible.current = shown
      if (shown && chatVisible.current) {
        setUnread(0)
      }
    })
    const offDelivery = desktop.onDelivery(({ room, id, state }) => {
      const runtime = connected.current.get(room)
      if (runtime) {
        updateRuntime(runtime, (rows) =>
          rows.map((row) => (row.id === id ? { ...row, notification: state } : row))
        )
      }
    })
    const flush = window.setInterval(() => {
      for (const runtime of connected.current.values()) {
        runtime.worker.flush()
        runtime.outbox.flush(runtime.items)
        refreshForum(runtime, true, true)
      }
    }, 5000)
    const offAccepted = desktop.onAccepted((e) => {
      const runtime = connected.current.get(e.room)
      if (!runtime || runtime.closed) {
        return
      }
      if (e.device === profile.device) {
        updateRuntime(
          runtime,
          (rows) =>
            rows.map((row) =>
              row.id === e.id && row.mine && !row.result
                ? {
                    ...row,
                    ...(e.progress
                      ? { progress: { ...e.progress, receivedAt: Date.now() } }
                      : { accepted: true, automation: 'running' as const }),
                    ...(e.threadId ? { threadId: e.threadId } : {}),
                  }
                : row
            ),
          true
        )
        return
      }
      if (!e.progress) {
        runtime.worker.accepted(e)
        return
      }
      const current = runtime.items.find((m) => m.id === e.id)
      if (
        !current ||
        current.type !== 'task' ||
        current.mine ||
        current.result ||
        current.peer !== e.device
      ) {
        return
      }
      const progress = e.progress
      runtime.worker.report(e.device, e.id, progress)
      updateRuntime(
        runtime,
        (rows) =>
          rows.map((m) =>
            m === current ? { ...m, progress: { ...progress, receivedAt: Date.now() } } : m
          ),
        true
      )
    })
    window.addEventListener('online', reconnect)
    void reloadRooms(true)
    const stopDispatch = desktop.onDispatch(({ query, deadline }) => {
      if (Date.now() > deadline) {
        return { error: '请求已超时，未处理。' }
      }
      if (!group.current) {
        return query.op === 'status'
          ? { connected: false }
          : { error: '当前未连接，无法派单或查询。不会离线补发。' }
      }
      try {
        const outgoing = (msg: Outgoing, peer?: string) => {
          if (msg.type === 'activity' || msg.type === 'result') {
            const runtime = activeRuntime.current
            const item = runtime?.items.find((m) => m.id === msg.id && m.peer === peer && !m.mine)
            const previous = item?.progress
            const progress =
              msg.type === 'activity'
                ? msg.progress
                : previous && {
                    phase: 'replied' as const,
                    idle: 0,
                    elapsed: Math.min(
                      86400,
                      previous.elapsed +
                        Math.max(0, Math.floor((Date.now() - previous.receivedAt) / 1000))
                    ),
                  }
            if (msg.type === 'activity') {
              send(msg, peer)
              if (runtime && item) {
                updateRuntime(
                  runtime,
                  (rows) =>
                    rows.map((m) =>
                      m === item
                        ? { ...m, progress: { ...msg.progress, receivedAt: Date.now() } }
                        : m
                    ),
                  true
                )
              }
            }
            if (runtime?.roomId && item?.type === 'task' && item.publicTask && progress) {
              void desktop
                .groupWork(runtime.roomId, { op: 'reportAgent', id: msg.id, progress })
                .catch(() => {})
            }
            if (msg.type === 'activity') {
              return
            }
            result(msg.id, msg.text, query.op === 'complete' ? completionOutcome(query) : undefined)
            flash('Codex 已回传任务摘要')
            return
          }
          if (msg.type === 'accepted') {
            send(msg, peer)
            update((a) => a.map((i) => (i.id === msg.id ? { ...i, accepted: true } : i)))
            flash('Codex 已接单')
            return
          }
          update((old) => [
            ...old,
            { ...msg, ...stamp(peer), mine: true, queued: true, at: Date.now(), viaCodex: true },
          ])
          outbox.current?.flush(list.current)
          flash(
            list.current.find((m) => m.id === msg.id)?.queued
              ? 'Codex 私信已排队'
              : '已从 Codex 发送私信'
          )
        }
        const data = group.current.handle(query, list.current, outgoing)
        if (
          query.op === 'assign' &&
          'state' in data &&
          data.state === 'sent' &&
          list.current.find((m) => m.id === query.ticket)?.queued
        ) {
          return { ...data, state: 'queued' }
        }
        if (query.op === 'classify' && 'intent' in data) {
          update((old) =>
            old.map((item) => (item.id === data.id ? { ...item, intent: data.intent } : item))
          )
        }
        return data
      } catch {
        return { error: '本次操作未确认，请核对连接和本次任务状态，勿更换编号重发。' }
      }
    })
    return () => {
      stopDispatch()
      offSettings()
      stopForum?.()
      stopPosts?.()
      offArrival()
      offVisible()
      offDelivery()
      window.clearInterval(flush)
      offAccepted()
      offNetwork()
      window.removeEventListener('online', reconnect)
    }
  }, [])
  useLayoutEffect(() => {
    if (!active || !rows.length || pinned.current) {
      latest()
    }
  }, [rows, active])
  useLayoutEffect(() => {
    const node = feed.current
    if (!node) {
      return
    }
    const observer = new ResizeObserver(() => {
      if (pinned.current) {
        latest()
      }
    })
    observer.observe(node)
    observer.observe(node.firstElementChild!)
    return () => observer.disconnect()
  }, [active, loadingRooms])
  function togglePanel(tab: Panel) {
    setPanel((prev) => (prev === tab ? null : tab))
  }
  function closeSearch() {
    setSearchOpen(false)
    setFilter('')
  }
  useEffect(() => {
    closeSearch()
    setPanel(null)
  }, [room?.roomId])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) {
        return
      }
      if (e.key === 'Escape') {
        if (modal) {
          dialog('')
        } else if (!chatShown) {
          showChat()
        } else if (panel) {
          setPanel(null)
        } else if (searchOpen) {
          closeSearch()
        }
      } else if (
        chatShown &&
        active &&
        !modal &&
        (e.metaKey || e.ctrlKey) &&
        e.key.toLowerCase() === 'f'
      ) {
        e.preventDefault()
        setPanel(null)
        setSearchOpen(true)
        searchBox.current?.select()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, modal, panel, searchOpen, chatShown, work.opened])
  async function attach(file: File) {
    const active = group.current
    if (!active || !/^image\/(png|jpeg|webp)$/.test(file.type) || file.size > 25_000_000) {
      flash('请选择 25 MB 以内的 PNG、JPEG 或 WebP 截图')
      return
    }
    setLoadingImage(true)
    try {
      const bitmap = await createImageBitmap(file)
      try {
        const canvas = document.createElement('canvas')
        const ratio = Math.min(1, 2560 / Math.max(bitmap.width, bitmap.height))
        canvas.width = Math.round(bitmap.width * ratio)
        canvas.height = Math.round(bitmap.height * ratio)
        canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
        let data = canvas.toDataURL('image/png')
        for (const quality of [0.9, 0.75, 0.55]) {
          if (data.length <= 1_500_000) {
            break
          }
          data = canvas.toDataURL('image/webp', quality)
        }
        if (data.length > 1_500_000 || !data.startsWith('data:image/')) {
          flash('图片太大，请裁剪出报错区域再发送')
          return
        }
        if (group.current === active) {
          setImage(data)
        }
      } finally {
        bitmap.close()
      }
    } catch {
      flash('无法读取截图，请重新选择')
    } finally {
      setLoadingImage(false)
    }
  }
  function beginFollow(item: Item) {
    clearSelection()
    if (loadingImage || (follow && follow.id !== item.id && (body.trim() || image))) {
      flash('请先完成或取消当前输入')
      return
    }
    if (!follow) {
      draft.current = { body, image }
      setBody('')
      setImage(undefined)
    }
    setFollow(item)
    composer.current?.focus()
  }
  function endFollow() {
    setBody(draft.current?.body ?? '')
    setImage(draft.current?.image)
    draft.current = undefined
    setFollow(undefined)
  }
  const followName = follow?.peer ? group.current?.label(follow.peer) : undefined
  const supplement = needsInput(follow?.result)
  const addressed = body.trim().match(/^@([^\s]+)\s+([\s\S]+)$/u)
  const requestText = addressed?.[2]
  const isRequest = useMemo(() => !!requestText && directRequest(requestText), [requestText])
  const canAssign = !!(
    work.directMode &&
    !follow &&
    !image &&
    addressed &&
    isRequest &&
    group.current?.target(addressed[1], true)
  )
  const assignmentError =
    assignment && !follow && !asking
      ? work.directMode !== 'auto'
        ? '当前群没有开启自动派单，可改为私信。'
        : image
          ? '截图仅支持私信。'
          : !addressed
            ? '请填写任务正文。'
            : group.current?.target(addressed[1], true)?.device !== assignment
              ? '负责人已变化，请重新选择。'
              : !isRequest
                ? '正文不符合公开派单条件，请核对内容或改为私信。'
                : ''
      : ''
  const publicTask = !assignmentError && canAssign && work.directMode === 'auto' && !onlyPrivate
  const workShare: Item['workShare'] =
    canAssign && !onlyPrivate ? (publicTask ? 'auto' : 'manual') : undefined
  async function askPersonal(card: RoomCard, text: string) {
    const runtime = activeRuntime.current
    if (
      !runtime ||
      runtime.roomId !== card.id ||
      !card.personal ||
      !card.revision ||
      card.mode === 'off'
    ) {
      flash('当前已暂停执行，可在群设置中更改群权限')
      return
    }
    const device = profile.device
    const id = cleanID()
    const request = {
      room: card.id,
      device,
      id,
      project: card.project,
      text,
      image,
      replyTo: follow?.id,
      agentRevision: card.revision,
    }
    const patch = (changes: Partial<Item>) =>
      updateRuntime(runtime, (rows) => rows.map((m) => (m.id === id ? { ...m, ...changes } : m)))
    try {
      updateRuntime(runtime, (rows) => [
        ...rows,
        {
          type: 'task',
          id,
          text,
          project: card.project,
          replyTo: follow?.id,
          image,
          peer: device,
          peerName: card.name,
          mine: true,
          ack: true,
          reported: true,
          automation: 'checking',
          agentRevision: card.revision,
          at: Date.now(),
        },
      ])
      setBody('')
      setImage(undefined)
      if (follow) {
        endFollow()
      }
      latest()
      const reply = await desktop.runAuto(request)
      if (reply.kind === 'result') {
        patch({
          result: reply.text,
          resultAt: Date.now(),
          threadId: reply.threadId,
          automation: 'sent',
          autoNote: reply.note,
        })
      } else {
        patch({
          automation: 'manual',
          autoNote: reply.kind === 'manual' ? reply.note : '未执行，请补充任务内容',
          cancelled: true,
        })
      }
    } catch {
      if (runtime.items.some((m) => m.id === id)) {
        patch({
          automation: 'manual',
          cancelled: true,
          autoNote: '任务已停止，请检查群权限和本机执行环境',
        })
      }
    }
  }
  function remind(old: string, who: string) {
    const existing = old.match(/^\[提醒 ([^\]]+)\] /)
    const names = new Set(existing?.[1].split('、'))
    names.add(who)
    return '[提醒 ' + [...names].join('、') + '] ' + old.slice(existing?.[0].length ?? 0)
  }
  function post() {
    if (assignmentError) {
      flash(assignmentError)
      return
    }
    recipients(false)
    if (asking) {
      const runtime = activeRuntime.current
      if (!board || !runtime || publishing || !question.trim() || !live || !canAsk) {
        return
      }
      setPublishing(true)
      void applyForum(runtime, {
        op: 'ask',
        room: board.room,
        text: question.trim(),
        to: chosen.map(({ device, name, ref }) => ({ device, name, ref })),
      })
        .then(() => {
          if (activeRuntime.current === runtime) {
            writeDraft('')
            pinned.current = true
            latest()
          }
        })
        .catch((e) => flash(e.message))
        .finally(() => setPublishing(false))
      return
    }
    let text = body.trim()
    if (!live || !text || loadingImage) {
      return
    }
    if (currentRoom?.personal) {
      void askPersonal(currentRoom, text)
      return
    }
    if (follow) {
      if (!followName || !byId.get(follow.id)?.result || continued.has(follow.id)) {
        flash('请从最新一条回复继续')
        return
      }
      if (!text.startsWith('@')) {
        text = '@' + followName + ' ' + text
      }
    }
    const g = group.current
    if (image && (!g || !text.startsWith('@'))) {
      flash('截图仅支持私信，请先 @一位同事')
      return
    }
    if (g) {
      const match = (image && /^@\S+$/.test(text) ? text + ' 请帮我排查截图中的问题' : text).match(
        /^@([^\s]+)\s+([\s\S]+)$/u
      )
      const id = cleanID()
      if (text.startsWith('@')) {
        const target = match && g.target(match[1], true)
        if (!target || !match) {
          flash('请用 @群内昵称 加空格指定一位收件人')
          return
        }
        if (follow && follow.peer !== target.device) {
          flash('追问只能发给原成员')
          return
        }
        const msg = {
          type: 'task' as const,
          ...(follow ? { replyTo: follow.id } : {}),
          id,
          project,
          text: match[2],
          ...(workShare ? { workShare } : {}),
          ...(image ? { image } : {}),
        }
        try {
          update((old) => [
            ...old,
            { ...msg, ...stamp(target.device), mine: true, queued: true, at: Date.now() },
          ])
          outbox.current?.flush(list.current)
          setFilter('')
          latest()
          if (follow) {
            endFollow()
            return
          }
          setImage(undefined)
        } catch (error) {
          flash(
            error instanceof Error && error.message === 'upgrade-peer'
              ? '请对方升级至 0.11.3 或更高版本后再发送截图或长私信'
              : '发送失败，请核对成员在线状态'
          )
          return
        }
      } else {
        if (text.length > 2400) {
          flash('长消息请用 @昵称 私发给同事')
          return
        }
        if (/[@＠]/.test(text)) {
          flash('请把 @昵称 放在开头，避免误发到群里')
          return
        }
        const msg = { type: 'chat' as const, id, project, text }
        const recipients = room?.members.filter((m) => m.online && !m.me) ?? []
        let sent = 0
        const waiting = new Set<string>()
        for (const member of recipients) {
          try {
            send(msg, member.device)
            waiting.add(member.device)
            sent++
          } catch {}
        }
        if (!sent) {
          flash('还没有可接收消息的在线同事')
          return
        }
        if (sent < recipients.length) {
          flash('部分成员未收到群消息')
        } else if (activeRuntime.current) {
          const receipts = (activeRuntime.current.receipts ??= new Map<string, Set<string>>())
          receipts.set(id, waiting)
          if (receipts.size > 256) {
            receipts.delete(receipts.keys().next().value!)
          }
        }
        update((old) => [...old, { ...msg, mine: true, at: Date.now() }])
      }
      setBody('')
      assign(undefined)
      setOnlyPrivate(false)
      return
    }
  }
  async function chooseCodex(automatic = false) {
    setBusy(true)
    setNote('')
    try {
      const result = await desktop.chooseCodex(automatic)
      if (typeof result === 'object') {
        setPreferred(result.preferred)
        setGrantFailure(undefined)
        flash(automatic ? '已恢复自动查找 Codex' : '已保存 Codex 位置')
      } else if (result === 'invalid') {
        setGrantFailure('mac_unverified')
      } else if (result === 'write') {
        setNote('无法保存 Codex 位置，请检查应用数据目录的写入权限。')
      }
    } catch {
      setNote('无法打开应用选择窗口，请重试。')
    } finally {
      setBusy(false)
    }
  }
  async function submit() {
    if (busy) {
      return
    }
    if (modal === 'automatic' && currentRoom) {
      setBusy(true)
      setNote('')
      setGrantFailure(undefined)
      try {
        const updated = await desktop.roomWorkspace(currentRoom.id, workdir, harness)
        if (!updated.ok) {
          setGrantFailure(updated.reason)
          return
        }
        setSaved(updated.cards)
        const card = updated.cards.find((row) => row.id === currentRoom.id)
        if (card) {
          applyPolicy(card)
        }
        dialog('')
        flash('已保存本机执行环境')
      } catch {
        setGrantFailure('ipc')
      } finally {
        setBusy(false)
      }
      return
    }
    if (modal === 'forget' && forget) {
      setBusy(true)
      try {
        setSaved(await desktop.roomForget(forget.id))
        work.forget(forget.id)
        connected.current.get(forget.id)?.group.close('已忘记本机群身份')
        setForget(undefined)
        dialog('')
      } catch {
        setNote('移除失败，原有记录已保留')
      } finally {
        setBusy(false)
      }
      return
    }
    if (modal === 'group') {
      if (groupStep === 'join' && codeComplete) {
        setNote('')
        setLoginForInvite(false)
        setGroupStep('verify')
      } else if (groupStep === 'name' || groupStep === 'create') {
        startGroup(groupStep === 'create')
      }
      return
    }
    if (modal === 'rename' && currentRoom && group.current) {
      const name = nickname.safeParse(newName.normalize('NFKC'))
      if (!name.success) {
        setNote('昵称限 1 至 16 个汉字、字母、数字、短横线或下划线')
        return
      }
      if (currentRoom.owner && !groupTitle.safeParse(title).success) {
        setNote('群聊名称须为 1 至 32 个字，不能包含控制字符')
        return
      }
      setBusy(true)
      try {
        await group.current.rename(name.data, currentRoom.owner ? title.trim() : undefined)
        dialog('')
        flash('已保存群资料')
      } catch (e) {
        setNote(
          e instanceof Error && e.message.includes('昵称已被使用')
            ? e.message
            : '群资料保存失败，请重试'
        )
      } finally {
        setBusy(false)
      }
      return
    }
    if (modal === 'end') {
      group.current?.close()
      dialog('')
      return
    }
    if (modal === 'net') {
      const networkChanged = edit !== config
      if (
        serviceLocked &&
        (!!config.official !== !!edit.official || config.broker !== edit.broker)
      ) {
        setNote('切换服务前请先暂离所有群')
        return
      }
      if (networkChanged && !configSchema.safeParse(edit).success) {
        if (connectionFields.current) {
          connectionFields.current.open = true
          connectionFields.current.scrollIntoView({ block: 'nearest' })
        }
        setNote('请核对服务地址。TURN 用户名与密码须同时填写。')
        return
      }
      setBusy(true)
      setNote('')
      try {
        const changed =
          registration &&
          registration.mode !== 'conflict' &&
          autoDispatch !== (registration.mode === 'on')
        if (changed) {
          try {
            const info = await desktop.setDispatch(autoDispatch)
            setRegistration(info)
            if (currentRoom && group.current?.roomId === currentRoom.id) {
              applyPolicy(currentRoom, info.mode === 'on')
            }
          } catch {
            setNote('无法更新 Codex 协作，请检查配置文件权限和同名服务后重试。')
            return
          }
        }
        if (runtime) {
          const next = await desktop.preferences({
            login: runtime.login,
            notifications: runtime.notifications,
            alerts: runtime.alerts,
          })
          if (next.login !== runtime.login) {
            setNote('登录启动未生效，请检查系统的登录项设置')
            return
          }
        }
        const saved = networkChanged ? await desktop.saveNet(edit) : true
        if (networkChanged) {
          pendingJoin.current = undefined
          setRelayNote(undefined)
        }
        setConfig(edit)
        for (const runtime of connected.current.values()) {
          runtime.group.retryPending(edit)
        }
        dialog('')
        flash(
          !saved
            ? '密码仅在本次运行有效'
            : changed && autoDispatch
              ? '已启用协作，可在 Codex 新会话中使用'
              : '已更新本机设置'
        )
      } catch (error) {
        setNote(
          error instanceof Error && error.message.includes('密码仍被锁定')
            ? '原中继密码仍被锁定，请先解锁或重新填写'
            : '无法保存设置'
        )
      } finally {
        setBusy(false)
      }
      return
    }
    if (!target || !live) {
      return
    }
    if (modal === 'answer') {
      if (!report.trim()) {
        return
      }
      try {
        result(
          target.id,
          (ask && !needsInput(report.trim()) ? clarificationPrefix : '') + report.trim(),
          ask ? { outcome: 'clarify', summary: report.trim() } : undefined
        )
        dialog('')
      } catch {
        setNote('未能发送结果')
      }
    }
  }
  const lost = (m: Item) => !!m.peer && !live
  const n = items.filter(
    (m) =>
      m.type === 'task' && (m.sample || m.intent === 'task' || m.accepted) && !m.result && !lost(m)
  ).length
  useEffect(() => {
    if (!room) {
      setImage(undefined)
    }
  }, [!!room])
  const privateName = followName ?? (room && body.trimStart().match(/^@([^\s]+)/u)?.[1])
  const pendingPeers = room?.members.filter((m) => m.online && !m.reachable) ?? []
  const retryLogin = config.official && account.state?.loginAvailable === true && (
    <button
      type="button"
      className="text"
      disabled={account.pending}
      onClick={() => void account.change(true)}
    >
      {account.pending ? '正在登录…' : '登录并重试'}
    </button>
  )
  return (
    <div className="window">
      <aside className={'workspace-sidebar' + (compact ? ' compact' : '')}>
        <div className="chrome">
          <button
            className="workspace-toggle"
            onClick={() => setCompact(!compact)}
            aria-expanded={!compact}
            title={compact ? '展开菜单' : '收起菜单'}
          >
            <SidebarSimple size={18} />
          </button>
        </div>
        <button
          type="button"
          className="brand"
          title={'Agents CoWork v' + version}
          aria-label="返回群聊"
          onClick={showChat}
        >
          <Logo />
          <strong>Agents CoWork</strong>
          <small className="version">v{version}</small>
        </button>
        <div className="workspace-menu" role="navigation" aria-label="工作台">
          <WorkspaceLink
            label="任务中心"
            icon={ListChecks}
            active={work.opened && !agentTab}
            count={work.unread}
            hint={work.status}
            onClick={() => {
              closeAgentManager()
              work.open()
            }}
          />
          <WorkspaceLink
            label="待我审批"
            icon={Tray}
            active={agentTab === 'approvals'}
            count={approvalCount}
            onClick={() => openAgentManager('approvals')}
          />
          <WorkspaceLink
            label="Agent 管理"
            icon={Cpu}
            active={agentTab === 'agents' || agentTab === 'groups'}
            onClick={() => openAgentManager()}
          />
          <WorkspaceLink
            label="执行记录"
            icon={ClockCounterClockwise}
            active={agentTab === 'runs'}
            onClick={() => openAgentManager('runs')}
          />
        </div>
        <div className="section">
          <span>群聊</span>
          <button
            title="创建或加入群聊"
            aria-label="创建或加入群聊"
            disabled={busy || (!offline && !live)}
            onClick={() => enter()}
          >
            <Plus size={17} />
          </button>
        </div>
        <nav aria-label="群聊列表">
          {saved.map((card) => {
            const selected = currentRoom?.id === card.id
            const count = selected ? unread : roomUnread[card.id]
            const duplicate = saved.some((x) => x.id !== card.id && x.title === card.title)
            return (
              <div
                className={'saved-row' + (selected && chatShown ? ' current' : '')}
                key={card.id}
              >
                <button
                  className="resume"
                  title={card.title + ' · ' + card.id.slice(0, 8).toUpperCase() + ' · ' + card.name}
                  aria-current={selected && chatShown ? 'page' : undefined}
                  aria-label={
                    duplicate
                      ? card.title + ' · ' + card.name + ' · ' + card.id.slice(0, 6)
                      : card.title
                  }
                  disabled={busy || (!offline && !live)}
                  onClick={() => enter(card)}
                >
                  <GroupAvatar room={card} />
                  <span>
                    <b>{card.title}</b>
                    {duplicate && (
                      <small>
                        {card.id.slice(0, 6).toUpperCase()} · {card.name}
                      </small>
                    )}
                  </span>
                </button>
                {!!count && (
                  <b className="room-unread" aria-label={`${count} 条新消息`}>
                    {count > 9 ? '9+' : count}
                  </b>
                )}
                {currentRoom?.id === card.id ? (
                  <button
                    className="profile-edit"
                    title="修改群资料"
                    aria-label="修改群资料"
                    onClick={editProfile}
                  >
                    <PencilSimple size={15} />
                  </button>
                ) : (
                  <button
                    className="forget"
                    title="忘记群组"
                    aria-label="忘记群组"
                    disabled={busy || !offline}
                    onClick={() => {
                      setForget(card)
                      dialog('forget')
                    }}
                  >
                    <Trash size={15} />
                  </button>
                )}
              </div>
            )
          })}
          {!loadingRooms && !saved.length && <div className="no-groups">还没有群聊</div>}
        </nav>
        <div className="sidefoot">
          {updates.badge}
          {config.official && <AccountButton account={account} settings={() => dialog('net')} />}
          <WorkspaceLink
            label="手机与权限"
            icon={DeviceMobile}
            active={agentTab === 'phone'}
            count={pairCount}
            onClick={() => openAgentManager('phone')}
          />
          <button
            className="settings"
            aria-label={pendingPeers.length ? undefined : '设置'}
            aria-description={updates.hint}
            onClick={() => dialog('net')}
            disabled={!offline && !room?.ready}
            title={
              room?.ready ? '设置协作、提醒和网络连接' : offline ? '设置' : '连接完成后可修改设置'
            }
          >
            <GearSix size={19} />
            <span>设置</span>
            {updates.dot}
            {pendingPeers.length > 0 && (
              <small className="pending-count">{pendingPeers.length} 人未连通</small>
            )}
          </button>
          <div className="identity" title={profile.device}>
            <Desktop size={21} />
            <div>
              我的设备<code>{profile.device}</code>
            </div>
          </div>
        </div>
      </aside>
      <main hidden={!chatShown} className={active ? 'chat-main' : undefined}>
        <header>
          <b className="room-name" title={currentRoom?.title}>
            {currentRoom?.title ?? (history ? '群聊记录' : '群聊')}
          </b>
          {room?.ready && (
            <span className="group-count">
              ({room.members.length + (board?.agents.length ?? 0)})
            </span>
          )}
          {!offline && (
            <span className={'tag ' + (live ? 'ok' : '')}>
              <PresenceDot online={live} />
              {live
                ? (room?.members.filter((m) => m.online).length ?? 0) + uiText(' 人在线')
                : '连接中'}
            </span>
          )}
          {live && n > 0 && <span className="task-count">{n} 项待完成</span>}
          {active && (
            <div className="header-actions">
              <button
                type="button"
                className="header-icon"
                aria-label="搜索本群记录"
                title="搜索本群记录"
                aria-expanded={searchOpen}
                onClick={() => {
                  if (searchOpen) {
                    closeSearch()
                  } else {
                    setPanel(null)
                    setSearchOpen(true)
                  }
                }}
              >
                <MagnifyingGlass size={19} />
              </button>
              {room ? (
                <>
                  <button
                    type="button"
                    className="header-icon"
                    id="members-toggle"
                    aria-label="群成员"
                    aria-controls="group-panel"
                    aria-expanded={panel === 'members'}
                    title="群成员与邀请"
                    onClick={() => togglePanel('members')}
                  >
                    <UsersThree size={20} />
                    成员
                  </button>
                  <button
                    type="button"
                    className="header-icon"
                    id="settings-toggle"
                    aria-label="群设置"
                    aria-controls="group-panel"
                    aria-expanded={panel === 'settings'}
                    title="群设置"
                    onClick={() => togglePanel('settings')}
                  >
                    <SlidersHorizontal size={20} />
                  </button>
                </>
              ) : (
                <button
                  className="end"
                  onClick={() => {
                    if (live) {
                      dialog('end')
                    } else {
                      setHistory(false)
                      update(() => [])
                    }
                  }}
                >
                  <SignOut />
                  {live ? '断开' : '返回'}
                </button>
              )}
            </div>
          )}
        </header>
        {active && searchOpen && (
          <div className="chat-search">
            <MagnifyingGlass size={17} />
            <input
              ref={searchBox}
              autoFocus
              type="search"
              className="history-filter"
              aria-label="搜索本群记录"
              placeholder="搜索本群记录"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            {filter.trim() && <span>{rows.length} 条结果</span>}
            <button
              type="button"
              className="header-icon"
              aria-label="关闭搜索"
              onClick={closeSearch}
            >
              <X size={17} />
            </button>
          </div>
        )}
        {loadingRooms ? (
          <div className="body">
            <div className="connect">正在检查上次的协作群…</div>
          </div>
        ) : !active ? (
          <div className="body">
            <div className="connect">
              {offline ? (
                <>
                  <Logo />
                  {!saved.length && (
                    <>
                      <h1>和 Agents 一起工作</h1>
                      <p>
                        {config.official
                          ? config.relayOnly
                            ? '已启用仅中继模式，连接将使用官方中继。'
                            : account.state?.kind === 'account'
                              ? '优先直连，网络受限时自动使用官方中继。'
                              : account.state?.kind === 'expired'
                                ? account.state.loginAvailable === true
                                  ? '请登录以恢复协作。'
                                  : '协作服务暂不可用，请检查服务设置。'
                                : '无需登录，直接建群或用群码加入。优先 P2P 直连，网络受限时尝试中继。'
                          : '创建群聊，或使用群码加入。'}
                      </p>
                    </>
                  )}
                  {storageError && (
                    <p className="warn">
                      群记录未能解锁。
                      <button className="text" onClick={() => void reloadRooms()}>
                        重试读取
                      </button>
                    </p>
                  )}
                  <button
                    id="group-open"
                    className="primary"
                    onClick={() => enter(undefined, 'create')}
                  >
                    <UserPlus size={18} />
                    创建群聊
                  </button>
                  <button id="group-join" onClick={() => enter(undefined, 'join')}>
                    加入群聊
                  </button>
                  {s.info && (
                    <div className="msg" role="status">
                      {uiText(s.info)}
                      {s.needsLogin && retryLogin}
                    </div>
                  )}
                </>
              ) : (
                <>
                  <h2>{uiText(s.info)}</h2>
                  {s.verify && (
                    <div className="check">
                      <ShieldCheck size={20} />
                      请确认双方数字一致　<b>{s.verify}</b>
                    </div>
                  )}
                  <button className="cancel" onClick={() => group.current?.close('已取消入群')}>
                    取消
                  </button>
                </>
              )}
            </div>
            <footer>
              <LockKey size={15} />
              WebRTC 加密传输 · 本机目录不会发给对方
            </footer>
          </div>
        ) : (
          <div className="room">
            {room && (
              <>
                {(room.notice || room.needsLogin) && (
                  <div className="roomNotice">
                    {room.notice || '本次网络需要中继，体验额度已用完。'}
                    {room.needsLogin && retryLogin}
                  </div>
                )}
                <div style={{ maxHeight: '22vh', overflowY: 'auto' }}>
                  {room.pending.map((p) => (
                    <div className="approvals" key={p.id}>
                      <b>{p.name} 申请加入</b>
                      <span>{p.device}</span>核对码 <code>{p.verify}</code>
                      <button type="button" onClick={() => group.current?.approve(p.id, false)}>
                        拒绝
                      </button>
                      <button
                        type="button"
                        className="primary"
                        onClick={() => group.current?.approve(p.id, true)}
                      >
                        允许入群
                      </button>
                    </div>
                  ))}
                </div>
              </>
            )}
            {arrival && arrival.room === room?.roomId && (
              <div className="arrival-anchor">
                <div className="arrival" role="status">
                  <button
                    type="button"
                    onClick={() => {
                      jumpToMessage(arrival.key)
                      setArrival(undefined)
                    }}
                  >
                    <Bell size={18} />
                    <span>
                      {uiText(arrival.title)} · @{arrival.from}
                    </span>
                    <b>查看</b>
                  </button>
                  <button type="button" aria-label="关闭提醒" onClick={() => setArrival(undefined)}>
                    <X size={15} />
                  </button>
                </div>
              </div>
            )}
            <div
              className="feed"
              ref={feed}
              onScroll={(event) => {
                const node = event.currentTarget
                pinned.current = node.scrollHeight - node.clientHeight - node.scrollTop < 24
                setShowLatest(!pinned.current)
              }}
            >
              <div className="timeline">
                {archive.older && (filter.trim() || allRows.length <= limit) && (
                  <button
                    className="older"
                    disabled={archive.loading}
                    onClick={() => {
                      archive.more()
                      setLimit((n) => n + 100)
                    }}
                  >
                    {archive.loading
                      ? '正在查找…'
                      : archive.failed
                        ? '重新加载'
                        : filter.trim()
                          ? '搜索更早的公开问答'
                          : '加载更早的公开问答'}
                  </button>
                )}
                {!filter.trim() && allRows.length > limit && (
                  <button type="button" className="older" onClick={() => setLimit((n) => n + 100)}>
                    加载更早的消息
                  </button>
                )}
                {filter.trim() && !rows.length && <div className="empty">没有匹配的记录</div>}
                {allRows.length === 0 && !filter.trim() && (
                  <div className="empty">
                    <ChatText size={40} weight="duotone" />
                    <h2>{currentRoom?.personal ? '个人群' : '开始群聊'}</h2>
                    <p>
                      {currentRoom?.personal
                        ? '直接向本机 Agent 提问。可在群设置中切换执行模式。'
                        : work.directMode === 'auto'
                          ? '@昵称 指定负责人，排查任务正文全群可见，闲聊仅私发。'
                          : '直接发到群里，或用 @昵称 私信同事。'}
                    </p>
                  </div>
                )}
                {rows.map((row) => {
                  if (row.publicPost && board) {
                    return (
                      <PublicMessage
                        key={row.key}
                        stop={(cmd) =>
                          void applyForum(activeRuntime.current!, cmd).catch((e) =>
                            flash(e.message)
                          )
                        }
                        reference={(target, quote, transfer) => {
                          if (follow || publishing || loadingImage) {
                            flash('请先完成当前操作')
                            return
                          }
                          if (transfer) {
                            setForward({ from: target, text: quote })
                            showPicker(true)
                            return
                          }
                          if (
                            !board.agents.some(
                              (a) =>
                                keyOf(a) === target &&
                                a.enabled &&
                                (a.device !== board.self || a.ready)
                            )
                          ) {
                            flash('原 Agent 已变化，请重新选择')
                            return
                          }
                          pickAgents([target], quote)
                        }}
                        post={row.publicPost}
                        state={board}
                        label={memberName}
                      />
                    )
                  }
                  const m = row.item
                  const parent = m.type === 'task' && m.replyTo ? byId.get(m.replyTo) : undefined
                  const child = continued.get(m.id)
                  const clarification = needsInput(m.result)
                  const usingDsh = currentRoom?.mode === 'local' && currentRoom.harness
                  return (
                    <article
                      key={row.key}
                      id={row.key}
                      tabIndex={-1}
                      className={row.mine ? 'mine' : ''}
                    >
                      <Avatar
                        agent={
                          row.reply
                            ? currentRoom?.personal ||
                              m.automation === 'ready' ||
                              m.automation === 'sent'
                            : m.viaCodex
                        }
                        self={row.mine}
                        name={row.mine ? currentRoom?.name || '我' : m.peerName || '同事'}
                      />
                      <MessageMeta
                        row={row}
                        group={!!room}
                        jump={jumpToMessage}
                        publicTask={!row.reply && m.type === 'task' && work.isPublic(m)}
                      />
                      {row.reply ? (
                        <>
                          <ReplyCard item={m} jump={jumpToMessage} followed={!!child} />
                          {child ? (
                            <button
                              className="follow-up"
                              onClick={() => jumpToMessage('message-' + child)}
                            >
                              {clarification ? '查看补充' : '查看追问'} ↓
                            </button>
                          ) : (
                            m.mine &&
                            m.peer &&
                            live && (
                              <button
                                type="button"
                                className={'follow-up' + (clarification ? ' supplement' : '')}
                                onClick={() => beginFollow(m)}
                              >
                                {clarification ? '补充信息' : '继续追问'}
                              </button>
                            )
                          )}
                        </>
                      ) : (
                        <>
                          {parent?.result && (
                            <button
                              className="follow-up"
                              onClick={() => jumpToMessage('reply-' + parent.id)}
                            >
                              ↳ {needsInput(parent.result) ? '补充' : '追问'} ·{' '}
                              {replyBody(parent.result).slice(0, 48)}
                            </button>
                          )}
                          {m.type === 'task' && m.image && (
                            <MessageImage src={m.image} alt="私信截图" />
                          )}
                          {m.type === 'chat' ? (
                            <div className="bubble">
                              <MessageContent text={m.text} />
                              {m.mine && !m.peer && m.ack && (
                                <small title="发送时在线的收件人均已确认收到">已送达</small>
                              )}
                              {work.card(m)}
                            </div>
                          ) : !m.sample && !m.accepted && m.intent !== 'task' ? (
                            <>
                              <div className="bubble">
                                <MessageContent text={m.text} />
                              </div>
                              {m.result ? null : m.automation === 'checking' ? (
                                <small className="lost-note">
                                  {usingDsh ? 'DeepSeek Harness 正在准备…' : 'Codex 正在判断意图…'}
                                </small>
                              ) : !m.mine && live && !lost(m) ? (
                                <div className="message-actions">
                                  {m.autoNote ? (
                                    <span title={m.autoNote}>{m.autoNote}</span>
                                  ) : m.intent ? (
                                    <span className="reviewed">
                                      Codex · {intentNames[m.intent]}
                                    </span>
                                  ) : m.hint && m.hint !== 'chat' ? (
                                    <span title="本机模型的初步判断，Codex 查看时复核">
                                      {hintNames[m.hint]}
                                    </span>
                                  ) : null}
                                  <button onClick={() => dialog('answer', m)}>回复</button>
                                </div>
                              ) : lost(m) ? (
                                <small className="lost-note">原连接已断开</small>
                              ) : null}
                            </>
                          ) : (
                            <div className={'ticket' + (m.text.length > 120 ? ' ticket-long' : '')}>
                              <div className="ticketlabel">
                                <ListChecks size={17} />
                                {m.sample ? '模拟订单' : m.accepted ? '任务' : 'Codex · 待办'}
                                <span>
                                  {m.result
                                    ? m.automation === 'ready'
                                      ? '等候重连'
                                      : clarification
                                        ? child
                                          ? '已补充'
                                          : '待补充'
                                        : '已回复'
                                    : m.automation === 'running'
                                      ? usingDsh
                                        ? 'DeepSeek Harness 处理中'
                                        : 'Codex 处理中'
                                      : lost(m)
                                        ? '原连接已断开'
                                        : m.accepted
                                          ? m.mine
                                            ? '对方已接单'
                                            : 'Codex 处理中'
                                          : m.mine
                                            ? m.ack
                                              ? '已送达'
                                              : '待确认'
                                            : '待处理'}
                                </span>
                              </div>
                              <div className="copy">
                                <MessageContent text={m.text} />
                              </div>
                              {(!m.mine || currentRoom?.personal) && m.threadId && (
                                <button
                                  className="text"
                                  onClick={() =>
                                    desktop
                                      .openThread(m.threadId!)
                                      .catch(() => flash('请从 Codex 最近对话中打开该任务'))
                                  }
                                >
                                  在 Codex 中查看 <ArrowSquareOut />
                                </button>
                              )}
                              {!m.result &&
                                !m.mine &&
                                live &&
                                m.automation !== 'running' &&
                                !lost(m) && (
                                  <div className="row">
                                    <button onClick={() => dialog('answer', m)}>回复</button>
                                  </div>
                                )}
                            </div>
                          )}
                        </>
                      )}
                      {!row.reply &&
                        m.type === 'task' &&
                        !m.result &&
                        !m.cancelled &&
                        m.progress &&
                        (m.accepted || m.progress.phase !== 'stopped') && (
                          <AgentActivity
                            status={{ ...m.progress, updated: m.progress.receivedAt }}
                          />
                        )}
                      {!row.reply && m.type === 'task' && work.card(m)}
                      {!row.reply && currentRoom?.personal && m.mine && !m.result && m.autoNote && (
                        <small className="lost-note">{m.autoNote}</small>
                      )}
                      {!row.reply && m.mine && m.type === 'task' && !m.ack && (
                        <div className="message-actions">
                          <span>
                            {m.cancelled
                              ? '已停止重试'
                              : (m.autoNote ??
                                (m.queued ? '待发送 · 连通后自动发送' : '已发出 · 待确认'))}
                          </span>
                          {live && !m.cancelled && (
                            <button
                              type="button"
                              onClick={() =>
                                update((rows) =>
                                  rows.map((i) => (i.id === m.id ? { ...i, cancelled: true } : i))
                                )
                              }
                            >
                              {m.workShare === 'auto' ? '停止私信重试' : '停止重试'}
                            </button>
                          )}
                        </div>
                      )}
                      {!row.reply &&
                        !m.mine &&
                        m.automation === 'manual' &&
                        m.intent === 'task' &&
                        !m.result && <small className="lost-note">{m.autoNote}</small>}
                    </article>
                  )
                })}
              </div>
            </div>
            {live && (
              <div className="composer">
                {asking && reference && (
                  <div className="follow-context">
                    <details>
                      <summary>查看引用 · {reference.slice(0, 36)}</summary>
                      <pre>{reference}</pre>
                    </details>
                    <button
                      type="button"
                      disabled={publishing}
                      onClick={() => {
                        references.current.delete(draftKey(targets))
                        writeDraft(question.slice(reference.length).trimStart())
                      }}
                    >
                      取消引用
                    </button>
                  </div>
                )}
                {board?.personal && board.agents.length > 0 && (
                  <div className="target-strip">
                    <button type="button" disabled={publishing} onClick={clearSelection}>
                      全部会话
                    </button>
                    {board.agents.map((a) => (
                      <button
                        type="button"
                        key={keyOf(a)}
                        disabled={
                          !a.enabled ||
                          !a.ready ||
                          board.paused ||
                          publishing ||
                          !!follow ||
                          loadingImage ||
                          !!image
                        }
                        aria-pressed={targets.includes(keyOf(a))}
                        onClick={() => pickAgents([keyOf(a)])}
                      >
                        <AgentAvatar name={a.name} portrait={a.avatar} />
                        {a.name}
                      </button>
                    ))}
                    <button type="button" onClick={() => togglePanel('members')}>
                      管理成员
                    </button>
                  </div>
                )}
                {assignmentError && (
                  <div className="follow-context">
                    <span role="status">{assignmentError}</span>
                    <button
                      type="button"
                      onClick={() => {
                        const member = room?.members.find((m) => m.device === assignment)
                        if (!member) {
                          flash('成员已离开，请重新选择')
                          return
                        }
                        setBody((old) => '@' + member.name + ' ' + old.replace(/^@\S*\s*/, ''))
                        assign(undefined)
                        setOnlyPrivate(true)
                      }}
                    >
                      改为私信
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        assign(undefined)
                        setBody('')
                        setOnlyPrivate(false)
                      }}
                    >
                      取消派单
                    </button>
                  </div>
                )}
                {recipientMenu && room && !asking && !follow && !currentRoom?.personal && (
                  <div className="recipient-menu">
                    <div>
                      <strong>选择收件人</strong>
                      <button type="button" onClick={() => recipients(false)}>
                        关闭
                      </button>
                    </div>
                    {room.members
                      .filter((m) => !m.me)
                      .map((m) => (
                        <div key={m.device}>
                          <b>{m.name}</b>
                          <button
                            type="button"
                            disabled={!m.online || !!image || /[@＠]/.test(body.replace(/^@$/, ''))}
                            onClick={() => {
                              setBody((old) => remind(old === '@' ? '' : old, m.name))
                              recipients(false)
                              composer.current?.focus()
                            }}
                          >
                            群内提醒
                          </button>
                          {['私信', '指派任务'].map((action, i) => (
                            <button
                              type="button"
                              key={action}
                              disabled={!!i && !!privateName && body !== '@' && onlyPrivate}
                              onClick={() => {
                                assign(i ? m.device : undefined)
                                setOnlyPrivate(!i)
                                setBody((old) => '@' + m.name + ' ' + old.replace(/^@\S*\s*/, ''))
                                recipients(false)
                                composer.current?.focus()
                              }}
                            >
                              {action}
                            </button>
                          ))}
                        </div>
                      ))}
                    {board && (
                      <button
                        type="button"
                        disabled={!!image || loadingImage || publishing}
                        onClick={() => {
                          recipients(false)
                          if (body === '@') {
                            setBody('')
                          }
                          showPicker(true)
                        }}
                      >
                        选择 Agent · 可多选
                      </button>
                    )}
                    <small>群内提醒对全群可见。派单以发送前的可见范围为准，截图仅私发。</small>
                  </div>
                )}
                {picker && board && (
                  <ForumPicker
                    key={board.room}
                    state={
                      forward
                        ? {
                            ...board,
                            agents: board.agents.filter((a) => keyOf(a) !== forward.from),
                          }
                        : board
                    }
                    selection={forward ? [] : targets}
                    label={memberName}
                    close={() => {
                      showPicker(false)
                      setForward(undefined)
                    }}
                    manage={() => {
                      showPicker(false)
                      openAgentManager('agents', board.room)
                    }}
                    edit={(cmd) => applyForum(activeRuntime.current!, cmd)}
                    apply={(keys) => {
                      pickAgents(keys, forward?.text)
                    }}
                  />
                )}
                {follow && (
                  <div className="follow-context">
                    <span>
                      {supplement ? '补充信息' : '追问'} · {replyBody(follow.result!).slice(0, 100)}
                    </span>
                    <button type="button" disabled={loadingImage} onClick={endFollow}>
                      {supplement ? '取消补充' : '取消追问'}
                    </button>
                  </div>
                )}
                <div className="bar">
                  {showLatest && (
                    <button type="button" className="jump-latest" onClick={latest}>
                      回到最新 ↓
                    </button>
                  )}
                  {room &&
                    !currentRoom?.personal &&
                    !asking &&
                    !privateName &&
                    !follow &&
                    !image &&
                    !body.includes('@') &&
                    room.members.some((m) => m.online && !m.me) && (
                      <select
                        aria-label="群提醒"
                        value=""
                        className="group-remind"
                        onChange={(e) => {
                          const who = e.currentTarget.value
                          if (!who || /[@＠\[\]]/.test(who)) {
                            return
                          }
                          setBody((old) => remind(old, who))
                          composer.current?.focus()
                        }}
                      >
                        <option value="">群提醒</option>
                        {room.members
                          .filter((m) => m.online && !m.me)
                          .map((m) => (
                            <option key={m.device} value={m.name}>
                              {m.name}
                            </option>
                          ))}
                      </select>
                    )}
                  {board && (
                    <>
                      <button
                        type="button"
                        aria-label="问 Agent"
                        title="在本群选择或添加项目 Agent"
                        disabled={!!follow || loadingImage || publishing || !!image}
                        className={asking ? 'forum-selected' : ''}
                        onClick={() => {
                          setForward(undefined)
                          showPicker(true)
                        }}
                      >
                        {asking && chosen.length === 1 && targets.length === 1 ? (
                          <AgentAvatar
                            name={chosen[0].name}
                            portrait={chosen[0].avatar}
                            className="chosen-agent"
                          />
                        ) : (
                          <Robot size={18} weight="duotone" />
                        )}
                        {asking
                          ? chosen.length === targets.length
                            ? chosen.map((a) => '@' + a.name).join(' ')
                            : '重新选择 Agent'
                          : '问 Agent'}
                      </button>
                      {asking && (
                        <button
                          aria-label="退出公开提问"
                          type="button"
                          disabled={publishing}
                          onClick={clearSelection}
                        >
                          <X size={15} />
                          退出
                        </button>
                      )}
                    </>
                  )}
                  {room && !asking && (
                    <>
                      <button
                        type="button"
                        className="attach"
                        aria-label={image ? '替换截图' : '添加截图'}
                        title="添加截图，也可直接粘贴。请先遮挡敏感信息"
                        disabled={loadingImage}
                        onClick={() => filePicker.current?.click()}
                      >
                        <ImageSquare size={20} />
                        {loadingImage ? '正在处理…' : null}
                      </button>
                      {!currentRoom?.personal && (
                        <button
                          type="button"
                          title="选择私信成员"
                          aria-label="选择私信成员"
                          disabled={!!follow}
                          onClick={() => recipients(!recipientMenu)}
                        >
                          <At size={19} />
                        </button>
                      )}
                    </>
                  )}
                  <span
                    className={'audience' + (publicTask ? ' public-task' : '')}
                    aria-live="polite"
                  >
                    {asking ? (
                      <UsersThree size={16} />
                    ) : !currentRoom?.personal && (publicTask || (room && !privateName)) ? (
                      <UsersThree size={16} />
                    ) : (
                      <LockKey size={15} />
                    )}
                    {asking
                      ? canAsk
                        ? board?.personal
                          ? '个人群 · 仅所选 Agent 执行'
                          : '问答全群可见 · 仅所选 Agent 执行'
                        : '目标或权限已变化，请重新选择'
                      : currentRoom?.personal
                        ? currentRoom.mode === 'off'
                          ? '暂停执行'
                          : currentRoom.mode === 'local'
                            ? '本机 · 本地模式'
                            : '本机 · 只读分析'
                        : publicTask
                          ? '群内公开任务正文 · @' + privateName + ' 负责'
                          : room
                            ? privateName
                              ? '仅发给 @' +
                                privateName.slice(0, 16) +
                                (group.current?.target(privateName, true)?.reachable === false
                                  ? ' · 连通后发送'
                                  : '')
                              : '发给群成员'
                            : '仅发给对方'}
                    {!asking && canAssign && work.directMode === 'auto' && (
                      <button
                        type="button"
                        className="visibility-choice"
                        onClick={() => {
                          assign(undefined)
                          setOnlyPrivate(!onlyPrivate)
                        }}
                      >
                        {onlyPrivate ? '改为公开派单' : '改为仅私发'}
                      </button>
                    )}
                  </span>
                  {room && !asking && (
                    <>
                      <input
                        type="file"
                        hidden
                        ref={filePicker}
                        accept="image/png,image/jpeg,image/webp"
                        onChange={(e) => {
                          const file = e.currentTarget.files?.[0]
                          if (file) {
                            void attach(file)
                          }
                          e.currentTarget.value = ''
                        }}
                      />
                      {image && (
                        <>
                          <MessageImage
                            key={image}
                            src={image}
                            alt="待发送截图"
                            thumbnail="attachment"
                          />
                          <button onClick={() => setImage(undefined)}>移除</button>
                        </>
                      )}
                    </>
                  )}
                </div>
                <div className="row">
                  <textarea
                    ref={composer}
                    onPaste={(e) => {
                      const file = e.clipboardData.files[0]
                      if (!asking && !loadingImage && room && file?.type.startsWith('image/')) {
                        e.preventDefault()
                        void attach(file)
                      }
                    }}
                    maxLength={asking ? 2400 : room ? 65536 : 2400}
                    readOnly={publishing}
                    value={asking ? question : body}
                    onChange={(e) => {
                      const value = e.target.value
                      if (asking) {
                        writeDraft(value)
                      } else {
                        if (!value && !follow) {
                          assign(undefined)
                        }
                        setBody(value)
                        recipients(value === '@' && !follow)
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.shiftKey) {
                        e.preventDefault()
                        recipients(false)
                        post()
                      }
                    }}
                    placeholder={
                      asking
                        ? board?.personal
                          ? '向所选项目提问…'
                          : '向选中的 Agent 公开提问…'
                        : currentRoom?.personal
                          ? currentRoom.mode === 'off'
                            ? '已暂停执行，请在群设置中切换模式'
                            : '向本机 Agent 提问…'
                          : follow
                            ? supplement
                              ? '填写对方需要的信息…'
                              : '围绕这条回复继续提问…'
                            : room
                              ? work.directMode === 'auto'
                                ? '输入群消息，@昵称 可公开派单或私聊…'
                                : '输入消息，或用 @昵称 加空格私信同事…'
                              : '输入消息，按回车发送…'
                    }
                  />
                  <button
                    id="post"
                    className="primary"
                    title={
                      asking
                        ? '问题和答复全群可见'
                        : publicTask
                          ? '任务正文对全群可见，回复仍为私信'
                          : '发送'
                    }
                    disabled={
                      asking
                        ? publishing || !question.trim() || !canAsk
                        : !!assignmentError ||
                          !body.trim() ||
                          loadingImage ||
                          (currentRoom?.personal && currentRoom.mode === 'off')
                    }
                    onClick={() => post()}
                  >
                    {asking
                      ? board?.personal
                        ? '提问'
                        : '公开提问'
                      : publicTask
                        ? '公开派单'
                        : '发送'}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </main>
      {!agentTab && work.center(currentRoom?.title, () => (currentRoom ? showChat() : enter()))}
      <AgentManager
        visit={(id) => {
          const g = saved.find((row) => row.id === id)
          if (g) {
            enter(g)
          }
        }}
        onTabChange={changeAgentTab}
        onPendingChange={setApprovalCount}
        devices={<div ref={setDeviceTarget} />}
        phonePairing={
          pairingAvailable ? <div className="workspace-pair" ref={setPhoneButtonTarget} /> : null
        }
      />
      {pairingAvailable && (
        <PhonePairing
          windows={windows}
          initiallyOpen={openPhone}
          deviceTarget={deviceTarget}
          buttonTarget={phoneButtonTarget}
          pendingChanged={setPairCount}
        />
      )}
      {chatShown && active && room && panel && (
        <GroupPanel
          key={panel + room.roomId}
          agentCount={board?.agents.length}
          separate={() => {
            setPanel(null)
            enter(undefined, 'create')
          }}
          agents={
            board &&
            currentRoom &&
            typeof desktop.projects === 'function' && (
              <GroupAgents
                room={currentRoom}
                board={board}
                picks={joinPicks}
                setPicks={pickMembers}
                label={memberName}
                ask={(key) => {
                  if (follow || publishing || loadingImage || image || privateName) {
                    flash('请先完成当前私信或任务')
                    return
                  }
                  setPanel(null)
                  pickAgents([key])
                }}
                edit={(cmd) => applyForum(activeRuntime.current!, cmd)}
                manage={(id) => {
                  setPanel(null)
                  openAgentManager('agents', board.room, id)
                }}
              />
            )
          }
          tab={panel}
          room={room}
          card={currentRoom}
          busy={busy}
          paused={paused}
          windows={windows}
          workdir={savedWorkdir}
          archiveStatus={archiveStatus}
          close={() => setPanel(null)}
          toggleAuto={toggleAuto}
          setMode={async (mode) => {
            const current = group.current
            if (!current || !currentRoom?.owner || busy) {
              return
            }
            setBusy(true)
            try {
              await current.changeMode(mode)
              flash('群权限已保存')
            } catch {
              flash('群权限保存失败，请重新连接原群后重试')
            } finally {
              setBusy(false)
            }
          }}
          edit={editProfile}
          invite={() => void group.current?.invite()}
          tools={() => openAgentManager('groups', currentRoom?.id)}
          automatic={() => openAutomatic()}
          choose={() => void chooseWorkdir(true)}
          leave={() => dialog('end')}
          flash={flash}
          mention={(m) => {
            if (asking) {
              flash('请先退出公开提问，再选择私信收件人')
              return
            }
            if (follow) {
              flash('请先取消当前补充或追问，再切换收件人')
              return
            }
            if (!m.reachable) {
              flash('当前未连通，私信将保存在本机，连通后自动发送')
            }
            assign(undefined)
            setOnlyPrivate(true)
            setBody((old) => '@' + m.name + ' ' + old.replace(/^@\S+\s*/, ''))
            setPanel(null)
            composer.current?.focus()
          }}
        />
      )}
      {modal && (
        <div
          className="overlay"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) {
              dialog('')
            }
          }}
        >
          <form
            className={modal === 'net' ? 'modal net-modal' : 'modal'}
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            <div className="title">
              <h2>
                {
                  {
                    group: choosingGroup
                      ? '群聊'
                      : groupStep === 'create'
                        ? '创建群聊'
                        : '加入群聊',
                    rename: currentRoom?.owner ? '修改群资料' : '修改群昵称',
                    automatic: '本机执行环境',
                    net: '设置',
                    answer: '回复这条消息',
                    forget: '忘记此群的本机身份？',
                    end: room
                      ? currentRoom?.personal
                        ? '暂离个人群？'
                        : '暂离协作群？'
                      : '断开连接？',
                  }[modal]
                }
              </h2>
              <button type="button" aria-label="关闭" onClick={() => dialog('')}>
                <X />
              </button>
            </div>
            {modal === 'automatic' && room && currentRoom && (
              <div className="modal-body">
                <div className="row grant-directory">
                  <b>{windows || harness ? '本机工作目录' : 'Codex 工作目录'}</b>
                  <button
                    type="button"
                    className="text"
                    disabled={busy}
                    onClick={() => void chooseWorkdir()}
                  >
                    <FolderSimple size={16} /> 选择目录
                  </button>
                </div>
                <code className="path">{workdir}</code>
                {workdir !== savedWorkdir && (
                  <p className="workdir-note">
                    {currentRoom.personal
                      ? '个人群的本地模式将使用此目录。'
                      : '此目录用于本机手动处理。只读分析仍使用群默认目录。'}
                  </p>
                )}
                {currentRoom.personal && (
                  <label>
                    本地模式使用
                    <select
                      id="personal-engine"
                      value={harness ? 'dsh' : 'codex'}
                      onChange={(e) => setHarness(e.target.value === 'dsh')}
                    >
                      <option value="codex">Codex</option>
                      <option value="dsh">DeepSeek Harness</option>
                    </select>
                  </label>
                )}
                {currentRoom.personal && harness && !windows && (
                  <p className="workdir-note">
                    请先在 DeepSeek Harness 中打开项目，再点「选择目录」选中同一工作目录。
                  </p>
                )}
                {currentRoom.personal && harness && windows && (
                  <DshPicker
                    key={currentRoom.id}
                    room={currentRoom.id}
                    workdir={workdir}
                    busy={busy}
                    select={(path) => {
                      setGrantFailure(undefined)
                      setWorkdir(path)
                    }}
                  />
                )}
                <p className="grant-scope">
                  只读分析仅使用群默认目录中的相关项目片段和本机选定的只读 MCP
                  工具。提问和截图可能发送给模型并消耗额度。
                </p>
                {grantFailure && (
                  <p className="warn" role="alert">
                    {grantErrors[grantFailure]}
                  </p>
                )}
                {preferred !== undefined && (
                  <div className="codex-location">
                    <span title={preferred ?? undefined}>
                      {preferred ? '优先使用 ' + readable(preferred) : '由 macOS 查找 Codex'}
                    </span>
                    <button
                      id="choose-codex"
                      className="text"
                      type="button"
                      disabled={busy}
                      onClick={() => void chooseCodex()}
                    >
                      <FolderSimple size={16} /> 选择 Codex.app
                    </button>
                    {preferred && (
                      <button
                        type="button"
                        className="text"
                        disabled={busy}
                        onClick={() => void chooseCodex(true)}
                      >
                        恢复自动查找
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
            {modal === 'forget' && forget && (
              <p>
                将永久删除本机在群 {forget.id.slice(0, 8).toUpperCase()}{' '}
                的身份、免码加入凭据和本机消息记录。其他成员仍能使用此群。
                {forget.owner ? '本机同时失去邀请新成员的群主密钥。' : ''}
                原设备不能凭新群码取回已删除的身份。如只想停止自动加入，请在群内取消「自动加入」。
              </p>
            )}
            {modal === 'rename' && currentRoom && (
              <div className="modal-body">
                <label>
                  我的群昵称
                  <input
                    id="my-nickname"
                    autoFocus
                    required
                    maxLength={16}
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                  />
                </label>
                {currentRoom.owner && (
                  <label>
                    群聊名称
                    <input
                      id="rename-group"
                      required
                      maxLength={32}
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                    />
                  </label>
                )}
              </div>
            )}
            {choosingGroup && (
              <div className="group-menu">
                <button type="button" onClick={() => setGroupStep('create')}>
                  <Plus size={18} /> 创建群聊 <CaretRight size={16} />
                </button>
                <button type="button" onClick={() => setGroupStep('join')}>
                  <UserPlus size={18} /> 加入群聊 <CaretRight size={16} />
                </button>
              </div>
            )}
            {modal === 'group' && askForPin && (
              <div className="modal-body">
                <label>
                  群验证码
                  <input
                    id="group-pin"
                    value={pin}
                    placeholder="输入群主分享的 8 位验证码"
                    inputMode="numeric"
                    autoFocus
                    autoComplete="off"
                    maxLength={32}
                    readOnly={groupStep === 'verify'}
                    onChange={(e) => {
                      const next = e.target.value.normalize('NFKC').replace(/[-\s]/g, '')
                      setPin(next)
                      setNote(/^\d{0,8}$/.test(next) ? '' : '群码需要 8 位数字')
                      setLoginForInvite(false)
                    }}
                  />
                </label>
              </div>
            )}
            {modal === 'group' && (groupStep === 'name' || groupStep === 'create') && (
              <div className="modal-body">
                {groupStep === 'name' && (
                  <div className="invite-ok">
                    <span role="status">
                      <ShieldCheck size={17} />
                      群码验证通过
                    </span>
                    <button
                      className="text"
                      type="button"
                      onClick={() => {
                        setPin('')
                        setNote('')
                        setGroupStep('join')
                      }}
                    >
                      更换验证码
                    </button>
                  </div>
                )}
                <label>
                  {groupStep === 'name' ? '我在群里的昵称' : '我的昵称'}
                  <input
                    id="group-alias"
                    autoFocus
                    maxLength={16}
                    value={alias}
                    placeholder="同事用 @昵称 给你发私信"
                    onChange={(e) => {
                      setAlias(e.target.value)
                      setNote('')
                    }}
                  />
                </label>
                {groupStep === 'create' && (
                  <>
                    <label>
                      群类型
                      <select
                        id="group-kind"
                        value={personal ? 'personal' : 'team'}
                        onChange={(e) => {
                          pickMembers([])
                          setPersonal(e.target.value === 'personal')
                        }}
                      >
                        <option value="team">协作群</option>
                        <option value="personal">个人群 · 仅限本机</option>
                      </select>
                    </label>
                    <label>
                      群聊名称
                      <input
                        id="group-title"
                        maxLength={32}
                        value={title}
                        placeholder={personal ? '个人群' : '协作群'}
                        onChange={(e) => setTitle(e.target.value)}
                      />
                    </label>
                    {typeof desktop.projects === 'function' && (
                      <GroupAgents personal={personal} picks={joinPicks} setPicks={pickMembers} />
                    )}
                  </>
                )}
                <p>
                  {groupStep === 'name'
                    ? '群主同意后即可加入。'
                    : personal
                      ? '默认本地模式，只在此设备发起任务，不能邀请成员。'
                      : '最多 8 人。默认只读分析，群主可统一暂停执行。'}
                  下次启动会自动进群。
                </p>
              </div>
            )}
            {modal === 'net' && (
              <div className="modal-body net-body">
                <button
                  type="button"
                  className="text"
                  onClick={() => void desktop.openMessageLink(sourceUrl)}
                >
                  Agents CoWork · AGPL-3.0 · 查看源代码
                </button>
                <label className="interface-language">
                  界面语言
                  <select
                    value={language}
                    aria-label="Language"
                    onChange={(e) => chooseLanguage(e.target.value as Language)}
                  >
                    <option value="system">跟随系统</option>
                    <option value="zh-Hans">{'简体中文' as string}</option>
                    <option value="zh-Hant">{'繁體中文' as string}</option>
                    <option value="en">English</option>
                  </select>
                </label>
                <ServiceSettings
                  account={account}
                  selected={!!edit.official}
                  active={!!config.official}
                  locked={serviceLocked}
                  choose={(next) => void chooseService(next)}
                />
                {updates.settings}
                <div className="settings-options">
                  {registration &&
                    (registration.mode === 'conflict' ? (
                      <p className="warn">
                        Codex 配置冲突，已保留原文件。请检查 cowork 和旧版 tandem_dispatch
                        后重新打开设置。
                        <code className="path">{registration.path}</code>
                      </p>
                    ) : (
                      <>
                        <SettingSwitch
                          label="开启协作"
                          disabled={busy}
                          checked={autoDispatch}
                          change={setAutoDispatch}
                        />
                        <p>关闭后，本机 Codex 将暂停处理群内请求。群主设置的群权限保持不变。</p>
                        {registration.mode === 'on' && !autoDispatch && (
                          <p>保存后将停用本机 MCP 和 Codex 群内自动处理。</p>
                        )}
                        {registration.mode !== 'on' && (
                          <p>本机 MCP 未启用。打开并保存可重新启用，恢复旧群已有授权。</p>
                        )}
                      </>
                    ))}
                  {runtime && (
                    <>
                      <SettingSwitch
                        label="登录时启动"
                        checked={runtime.login}
                        disabled={!runtime.background}
                        change={(login) => setRuntime({ ...runtime, login })}
                      />
                      <SettingSwitch
                        label="收到群消息、私信、任务或回复时提醒我"
                        checked={runtime.alerts}
                        change={(alerts) => setRuntime({ ...runtime, alerts })}
                      />
                      <SettingSwitch
                        label="收到回复时提醒原Agent会话"
                        checked={runtime.notifications}
                        change={(notifications) => setRuntime({ ...runtime, notifications })}
                      />
                    </>
                  )}
                </div>
                {!edit.official && (selfHostedWarning || relayNote) && (
                  <p className="warn" role="status">
                    {selfHostedWarning || relayNote}
                  </p>
                )}
                <details className="connection-fields" ref={connectionFields}>
                  <summary>
                    连接配置
                    <CaretRight size={15} weight="bold" />
                  </summary>
                  {!edit.official && (
                    <div className="net-fields">
                      {(['broker', 'stun', 'turn', 'username', 'password'] as const).map((k) => {
                        const credential = k === 'username' || k === 'password'
                        return (
                          <label key={k} className={credential ? 'half' : ''}>
                            {
                              {
                                broker: '信令服务 · MQTT over WSS',
                                stun: 'STUN 服务器',
                                turn: 'TURN 中继服务器',
                                username: '中继账号',
                                password: '中继密码',
                              }[k]
                            }
                            <input
                              autoComplete="off"
                              disabled={serviceLocked && k === 'broker'}
                              type={k === 'password' ? 'password' : 'text'}
                              value={edit[k]}
                              onChange={(e) => {
                                if (k === 'turn') {
                                  setEdit({
                                    ...edit,
                                    turn: e.target.value,
                                    username: '',
                                    password: '',
                                  })
                                } else {
                                  setEdit({ ...edit, [k]: e.target.value })
                                }
                              }}
                            />
                          </label>
                        )
                      })}
                    </div>
                  )}
                  <label className="box">
                    <input
                      type="checkbox"
                      checked={edit.relayOnly}
                      onChange={(e) => setEdit({ ...edit, relayOnly: e.target.checked })}
                    />
                    新连接只走 TURN 中继
                  </label>
                  <p>
                    {edit.official
                      ? '默认优先直连，受限时自动使用官方中继。仅中继模式不可用时会停止连接。'
                      : '自定义中继需填写账号和密码。未指定传输方式时同时尝试 UDP 和 TCP。'}
                  </p>
                  {!edit.official && (
                    <div className="relay-actions">
                      <button
                        type="button"
                        className="text"
                        onClick={() => {
                          setEdit(serviceLocked ? { ...defaults, broker: config.broker } : defaults)
                        }}
                      >
                        恢复默认设置
                      </button>
                    </div>
                  )}
                </details>
                <ConnectionDiagnosis
                  net={edit}
                  rooms={connected.current}
                  disabled={!!edit.official !== !!config.official}
                />
              </div>
            )}
            {modal === 'answer' && (
              <div className="modal-body">
                <div className="answer-context">
                  <b>仅发给 @{target?.peerName}</b>
                  <span>{target?.text.slice(0, 120)}</span>
                </div>
                <label className="box">
                  <input type="checkbox" checked={ask} onChange={(e) => setAsk(e.target.checked)} />
                  请对方补充信息
                </label>
                <textarea
                  autoFocus
                  maxLength={ask ? 2400 - clarificationPrefix.length : 2400}
                  value={report}
                  onChange={(e) => setReport(e.target.value)}
                  placeholder={
                    ask ? '还缺哪些必要信息？例如目标环境和日期范围。' : '核对内容后将结果发给对方…'
                  }
                />
              </div>
            )}
            {modal === 'end' && (
              <p>
                {room
                  ? '只断开本机，其他成员仍能在群里协作。' +
                    (currentRoom?.auto
                      ? '下次启动将自动加入此群。'
                      : '稍后可从已保存的群免码进入。')
                  : ''}
                暂离本群会中断本群未完成的任务，其他群继续在线。已保存的私信和结果在重新入群后继续投递。
              </p>
            )}
            {note && (
              <p className="warn" role="alert">
                {note} {modal === 'group' && loginForInvite && retryLogin}
              </p>
            )}
            {!choosingGroup && (
              <div className="actions">
                <button type="button" onClick={() => dialog('')}>
                  取消
                </button>
                <button
                  id="confirm"
                  className="primary"
                  disabled={
                    busy ||
                    (modal === 'group' &&
                      (groupStep === 'verify' || (askForPin ? !codeComplete : !alias.trim()))) ||
                    (modal === 'answer' &&
                      (!report.trim() ||
                        (ask && report.trim().length > 2400 - clarificationPrefix.length)))
                  }
                  type="submit"
                >
                  {
                    {
                      group:
                        groupStep === 'create'
                          ? '创建群聊'
                          : groupStep === 'name'
                            ? '申请加入'
                            : groupStep === 'verify'
                              ? '正在验证…'
                              : '验证群码',
                      rename: '保存',
                      switch: '继续',
                      automatic: '保存设置',
                      net: room?.ready && pendingPeers.length ? '保存并重试' : '保存设置',
                      answer: ask ? '发送提问' : '发送回复',
                      end: room ? '暂离' : '断开',
                      forget: '忘记本机身份',
                    }[modal]
                  }
                </button>
              </div>
            )}
          </form>
        </div>
      )}
      {notice && (
        <div className="toast" role="status">
          {notice}
        </div>
      )}
    </div>
  )
}
const startup = document.getElementById('startup')
if (startup) {
  startup.querySelector('p')!.textContent = uiText('正在启动') + '…'
  startup.querySelector('button')!.textContent = uiText('重新加载')
}
function reportLaunchFailure() {
  const root = document.getElementById('app')!
  if (startup) {
    root.replaceChildren()
    startup.querySelector('p')!.textContent = uiText('无法加载群聊界面，请重新加载。')
    startup.querySelector('button')!.disabled = false
  } else {
    root.textContent = '无法加载群聊界面，请重新打开应用。'
  }
  void desktop.launchFailed().catch(() => {})
}
desktop
  .settings()
  .then(({ version, profile, net, relayWarning, codexApp, windowsCodex, openPhone }) =>
    createRoot(document.getElementById('app')!, { onUncaughtError: reportLaunchFailure }).render(
      <App
        version={version}
        initial={profile}
        net={net}
        relayWarning={relayWarning}
        codexApp={codexApp}
        windowsCodex={windowsCodex}
        openPhone={openPhone}
      />
    )
  )
  .catch(reportLaunchFailure)
