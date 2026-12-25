import { createPortal } from 'react-dom'
import type { ForumView, ForumCommand } from './wire'
import { keyOf } from './picker'
import { useState, useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import {
  Plus,
  CaretDown,
  CaretRight,
  Cpu,
  FolderSimple,
  MagnifyingGlass,
  ShieldCheck,
  Users,
  Trash,
  Play,
  X,
  ArrowLeft,
} from '@phosphor-icons/react'
import {
  desktops,
  avatars,
  providers,
  type Check,
  type Project,
  type Provider,
  type LibraryCommand,
  type LibraryResult,
  type Catalog,
  type Portrait,
} from './catalog'
import { AgentAvatar, GroupAvatar } from '../avatars'
import type { AgentState } from '../agents/management'
import { label as localize } from '../language'
import { Duration } from './picker'
import { DesktopMark, ModelMark, Mark, statusOf } from '../agents/settings-shared'
import { ProxyFields, proxyDraft, selectedProxy, type ProxyDraft } from '../agents/settings-proxy'
import './projects.css'

export function useLibrary(shown: boolean) {
  const [catalog, set] = useState<Catalog>()
  const [diagnosis, record] = useState<{ key: string; result?: Check; pending: boolean }>()
  const [issue, warn] = useState('')
  const [busy, wait] = useState(false)
  const request = useRef(0)
  const locked = useRef(false)
  async function send(cmd: LibraryCommand, manual = false): Promise<LibraryResult | undefined> {
    if (locked.current) {
      return
    }
    const active = manual || cmd.op !== 'catalog'
    const seq = ++request.current
    if (active) {
      locked.current = true
      wait(true)
      warn('')
    }
    try {
      const result = await window.desk.projects(cmd)
      if (seq !== request.current) {
        return
      }
      if (result.catalog) {
        set(result.catalog)
      }
      if (result.error) {
        warn(result.error)
        return
      }
      return result
    } catch {
      warn('无法读取本机项目，请稍后重试。')
    } finally {
      if (active && seq === request.current) {
        locked.current = false
        wait(false)
      }
    }
  }
  useEffect(() => {
    if (!shown) {
      return
    }
    const refresh = () => void send({ op: 'catalog' })
    refresh()
    const off = window.desk.onAgentChange?.(refresh)
    const timer = setInterval(refresh, 8000)
    return () => {
      clearInterval(timer)
      off?.()
      request.current++
      locked.current = false
      wait(false)
      warn('')
      set(undefined)
      record(undefined)
    }
  }, [shown])
  async function diagnose(key: string) {
    if (locked.current) {
      return
    }
    record({ key, pending: true })
    const response = await send({ op: 'diagnose' })
    record((prev) => (prev?.key === key ? { key, pending: false, result: response?.check } : prev))
  }
  return { catalog, issue, send, busy, clear: () => warn(''), diagnose, diagnosis }
}
type Controls = ReturnType<typeof useLibrary>
function Drawer({
  back,
  centered = false,
  title,
  close,
  busy,
  children,
}: {
  title: string
  centered?: boolean
  back?(): void
  close: () => void
  busy: boolean
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog
      ref={ref}
      aria-label={title}
      className={centered ? 'am project-drawer project-modal' : 'am project-drawer'}
      onCancel={(e) => {
        e.stopPropagation()
        e.preventDefault()
        if (!busy) {
          close()
        }
      }}
    >
      <header>
        {back && (
          <button className="am-link" disabled={busy} aria-label="上一步" onClick={back}>
            <ArrowLeft size={18} />
          </button>
        )}
        <h2>{title}</h2>
        <button type="button" aria-label="关闭详情" disabled={busy} onClick={close}>
          <X size={18} />
        </button>
      </header>
      {children}
    </dialog>
  )
}
function projectKey(p: Project) {
  return { id: p.id, revision: p.revision }
}
function proxyLabel(mode: ProxyDraft['mode']) {
  return (
    localize('网络代理') +
    ' · ' +
    localize({ auto: '自动检测', off: '直连', manual: '手动代理', pending: '待确认' }[mode])
  )
}
function tools(state: AgentState, library: Catalog) {
  return [
    ...state.agents
      .map((a) => ({
        id: a.source === 'desktop' && a.kind === 'codex' ? 'codex' : a.agentRef,
        connectionId: a.agentRef,
        detail: [a.version, a.path, proxyLabel(proxyDraft(a).mode)].filter(Boolean).join(' · '),
        label: a.label + (['qoder', 'workbuddy'].includes(a.source) ? ' · CLI' : ''),
        status: statusOf(a, state.outbound),
        icon: <Mark agent={a} />,
        enabled: a.enabled,
        ready: a.enabled && (a.canDelegate || a.status === 'localOnly'),
        noGroups: a.kind === 'a2a',
        localOnly: a.kind === 'dsh' || a.kind === 'a2a' || !!a.qualification?.project,
        installed: state.installed?.includes(a.label) || !!a.version,
      }))
      .sort((a, b) => Number(b.installed) - Number(a.installed)),
    ...(library.desktops ?? [])
      .filter((d) => d.registered)
      .map((d) => ({
        id: d.id,
        connectionId: d.id,
        detail: 'MCP',
        label: desktops[d.id] + ' · 桌面版',
        status: d.busy
          ? '处理中'
          : d.ready
            ? '可接单'
            : d.connected
              ? '已连接 · 未接单'
              : '等待连接',
        icon: <DesktopMark id={d.id} />,
        enabled: true,
        ready: d.ready,
        localOnly: false,
        installed: true,
      })),
    ...library.cloud.map((c) => ({
      id: c.provider,
      connectionId: c.provider,
      detail: c.model + ' · ' + proxyLabel(c.proxy.mode),
      label: localize(providers[c.provider].name) + ' · ' + c.model,
      status: !c.enabled ? '已停用' : c.verified ? '已连接' : '待检测',
      icon: <ModelMark id={c.provider} />,
      enabled: c.enabled,
      ready: c.enabled && c.verified,
      localOnly: false,
      installed: false,
    })),
  ]
}
type Navigation = {
  visit?: (id: string) => void
  settings: (id: string) => void
  probe: (id: string) => Promise<string>
}
type ListProps = {
  navigation?: Navigation
  focus?: string
  state: AgentState
  library: Controls
  scope?: string
  runs: () => void
}
type ProjectTool = ReturnType<typeof tools>[number]
type ProjectDraft = {
  project?: Project
  name: string
  about: string
  avatar: Portrait
  tool: string
  root: string
  enabled: boolean
  preview: boolean
  teams: AgentState['groups']
  groups: string[]
}

function newDraft(
  { state, scope }: ListProps,
  list: ProjectTool[],
  project?: Project
): ProjectDraft {
  const teams = state.groups
    .filter((g) => g.revision && g.mode)
    .sort((a, b) => Number(b.id === scope) - Number(a.id === scope))
  const active = teams.find(
    (g) => g.id === scope && (g.mode === 'read' || (g.personal && g.mode === 'local'))
  )
  const preferred =
    list.find((t) => t.enabled && t.id === localStorage.getItem('agents-cowork.preferred-tool')) ??
    list.find((t) => t.id === 'codex' && t.enabled) ??
    list.find((t) => t.enabled)
  return {
    project,
    name: project?.name ?? '',
    about: project?.about ?? '',
    avatar: project?.avatar ?? avatars[0],
    tool: project?.tool ?? preferred?.id ?? '',
    root: project?.root ?? '',
    enabled: project?.enabled ?? !!active,
    preview: !!project?.preview,
    teams,
    groups: project?.rooms.map((g) => g.room) ?? (active ? [active.id] : []),
  }
}

function ToolLabel({ tool }: { tool?: ProjectTool }) {
  return (
    <span className="project-engine" title={tool?.label}>
      {tool?.icon}
      <span>{tool?.label ?? '工具已移除'}</span>
    </span>
  )
}

export function Projects(props: ListProps) {
  const { library, state, scope } = props
  const [search, filter] = useState('')
  const [searching, showSearch] = useState(false)
  const [selected, select] = useState<string>()
  const drafts = useRef(new Map<string, ProjectDraft>())
  const rail = useRef<HTMLDivElement>(null)
  const catalog = library.catalog
  const editing = !!selected && selected !== 'new'
  useLayoutEffect(() => {
    rail.current
      ?.querySelector('[aria-pressed=true]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [selected])
  const focused = useRef(false)
  useEffect(() => {
    if (props.focus && catalog && !focused.current) {
      focused.current = true
      const item = catalog.projects.find((p) => p.id === props.focus)
      if (item) {
        edit(item)
      }
    }
  }, [props.focus, catalog])
  if (!catalog) {
    return <p role="status">{library.issue || '正在读取项目…'}</p>
  }
  const list = tools(state, catalog)
  const room = state.groups.find((g) => g.id === scope)
  const label = (room: string) => state.groups.find((g) => g.id === room)?.title ?? '已失效的群'
  const query = search.toLowerCase().trim()
  const projects = catalog.projects
  const visible =
    editing || !query
      ? projects
      : projects.filter((p) =>
          [
            p.name,
            p.root,
            p.about,
            list.find((t) => t.id === p.tool)?.label,
            ...p.rooms.map((g) => label(g.room)),
          ]
            .join(' ')
            .toLowerCase()
            .includes(query)
        )
  function edit(project?: Project) {
    library.clear()
    const id = project?.id ?? 'new'
    if (!drafts.current.has(id)) {
      drafts.current.set(id, newDraft(props, list, project))
    }
    select(id)
  }
  async function toggleFromList(project: Project) {
    const result = await library.send({ op: 'toggle', ...projectKey(project) })
    const saved = result?.catalog?.projects.find((row) => row.id === project.id)
    const draft = drafts.current.get(project.id)
    // 只更新本次开关操作对应的版本，未保存的名称、目录和群选择仍留在草稿。
    if (saved && draft?.project?.revision === project.revision) {
      drafts.current.set(project.id, { ...draft, project: saved, enabled: saved.enabled })
    }
  }
  function close(saved = false) {
    library.clear()
    select(undefined)
    if (selected) {
      drafts.current.delete(selected)
    }
    if (saved) {
      filter('')
      showSearch(false)
    }
  }
  const draft = selected && drafts.current.get(selected)
  return (
    <div className={editing ? 'projects project-split' : 'projects'}>
      <section aria-label="我的 Agent" className={editing ? 'project-rail' : 'project-index'}>
        {!selected && library.issue && <p role="alert">{library.issue}</p>}
        {projects.length === 0 ? (
          <div className="project-intro">
            <Cpu size={42} weight="duotone" />
            <h2>还没有 Agent</h2>
            <p>选择项目目录和 AI 工具，创建第一个 Agent。</p>
            <button onClick={() => edit()} disabled={library.busy}>
              <Plus size={17} />
              新建第一个 Agent
            </button>
          </div>
        ) : (
          <>
            <div className="project-actions">
              <h2>
                我的 Agent <span>{projects.length}</span>
              </h2>
              {!editing && (
                <>
                  <button
                    type="button"
                    className="am-link"
                    aria-label="搜索项目 Agent"
                    aria-expanded={searching}
                    onClick={() => {
                      filter('')
                      showSearch(!searching)
                    }}
                  >
                    {searching ? <X size={17} /> : <MagnifyingGlass size={17} />}
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={library.busy}
                    onClick={() => edit()}
                  >
                    <Plus size={16} />
                    新建 Agent
                  </button>
                </>
              )}
            </div>
            {!editing && searching && (
              <input
                className="project-search"
                type="search"
                autoFocus
                aria-label="搜索项目 Agent"
                placeholder="搜索项目、工具或群聊"
                value={search}
                onChange={(e) => filter(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    filter('')
                    showSearch(false)
                  }
                }}
              />
            )}
            {!editing && room && (
              <p className="project-scope">
                选择已有 Agent，在「加入的群」中勾选「{room.title}」后保存。新建时已为你预选本群。
              </p>
            )}
            {!editing && (
              <div className="project-labels">
                <span>名称与简介</span>
                <span>AI 工具</span>
                <span>已加入群聊</span>
                <span>开启协作</span>
              </div>
            )}
            <div className="project-list" ref={rail}>
              {!visible.length && <p>没有匹配的项目</p>}
              {visible.map((p) => {
                const tool = list.find((t) => t.id === p.tool)
                return (
                  <div key={p.id} className="project-entry">
                    <button
                      type="button"
                      className="project-open"
                      aria-label={'编辑 ' + p.name}
                      aria-pressed={editing ? selected === p.id : undefined}
                      disabled={library.busy}
                      onClick={() => edit(p)}
                    >
                      <span className="project-identity">
                        <AgentAvatar name={p.name} portrait={p.avatar} className="project-icon" />
                        <span>
                          <strong title={p.name}>{p.name}</strong>
                          {editing ? (
                            <ToolLabel tool={tool} />
                          ) : (
                            p.about && <small title={p.about}>{p.about}</small>
                          )}
                          {!editing && !tool?.enabled && (
                            <small className="project-warning">
                              {tool?.status ?? '工具已移除'}
                            </small>
                          )}
                        </span>
                      </span>
                      {!editing && (
                        <>
                          <ToolLabel tool={tool} />
                          <span
                            className="project-joined"
                            title={p.rooms.map((g) => label(g.room)).join('、')}
                          >
                            <Users size={16} />
                            {p.rooms.length ? <>{p.rooms.length} 个群</> : '未加入'}
                          </span>
                          <CaretRight size={16} />
                        </>
                      )}
                    </button>
                    {!editing && (
                      <button
                        type="button"
                        role="switch"
                        aria-checked={p.enabled}
                        aria-label={p.name + ' 协作'}
                        disabled={library.busy || (!p.enabled && !tool?.enabled)}
                        onClick={() => void toggleFromList(p)}
                      />
                    )}
                  </div>
                )
              })}
            </div>
          </>
        )}
      </section>
      {selected && draft && (
        <ProjectForm
          key={selected}
          library={library}
          list={list}
          navigation={props.navigation}
          runs={props.runs}
          draft={draft}
          remember={(value) => drafts.current.set(selected, value)}
          close={close}
        />
      )}
    </div>
  )
}
function GroupSelection({
  draft,
  cancel,
  apply,
}: {
  draft: ProjectDraft
  cancel: () => void
  apply: (patch: Partial<ProjectDraft>) => void
}) {
  const [groups, join] = useState(draft.groups)
  const [preview, previewOnly] = useState(draft.preview)
  return (
    <Drawer centered title="加入的群" close={cancel} busy={false}>
      <div className="project-fields">
        <p>各群的工具授权互相独立。保存 Agent 后生效。</p>
        <div>
          {draft.teams.map((g) => {
            const selected = groups.includes(g.id)
            return (
              <label className="project-check" key={g.id}>
                <input
                  type="checkbox"
                  checked={selected}
                  disabled={g.mode !== 'read' && !(g.personal && g.mode === 'local') && !selected}
                  onChange={() =>
                    join(selected ? groups.filter((r) => r !== g.id) : [...groups, g.id])
                  }
                />
                <GroupAvatar room={g} />
                <span>
                  {g.title}
                  {g.personal ? ' · 个人群' : ''}
                </span>
                <small>
                  {g.personal && g.mode === 'local'
                    ? '本地模式'
                    : g.mode !== 'read'
                      ? '群已暂停'
                      : draft.project?.rooms.some((r) => r.room === g.id && !r.active)
                        ? '本群已暂停'
                        : g.mcp
                          ? g.mcp.tools.length + ' 个只读工具'
                          : '只读'}
                </small>
              </label>
            )
          })}
          {!draft.teams.length && <small>还没有协作群。可以先保存，稍后再加入。</small>}
        </div>
        {draft.tool === 'codex' && (
          <label className="project-check">
            <input
              type="checkbox"
              checked={preview}
              onChange={(e) => previewOnly(e.target.checked)}
            />
            <span>
              只读分析时仅使用本次选中的资料
              <small>
                每次由本机选择并预览最多五个文本片段，停用自动摘取和工具查询。个人群本地模式另行确认。
              </small>
            </span>
          </label>
        )}
      </div>
      <footer>
        <button onClick={cancel}>取消</button>
        <button className="primary" onClick={() => apply({ groups, preview })}>
          完成
        </button>
      </footer>
    </Drawer>
  )
}

function ProjectForm({
  navigation,
  draft,
  remember,
  close,
  list,
  library,
  runs,
}: {
  navigation?: Navigation
  draft: ProjectDraft
  remember: (next: ProjectDraft) => void
  close: (saved?: boolean, project?: Project) => void
  list: ProjectTool[]
  library: Controls
  runs: () => void
}) {
  const [values, update] = useState(draft)
  const { project: p, avatar, name, about, tool, root, enabled, preview, teams, groups } = values
  const [portraits, showPortraits] = useState(false)
  const [memberships, showMemberships] = useState(false)
  const [testResult, reportCheck] = useState('')
  const [links, showLinks] = useState(false)
  const [connection, showConnection] = useState(false)
  const [question, write] = useState('')
  const [answer, show] = useState('')
  const { busy, issue, send } = library
  const target = list.find((t) => t.id === tool)
  const others =
    library.catalog?.projects.filter((row) => row.id !== p?.id && row.tool === tool) ?? []
  const duplicate = library.catalog?.projects.some(
    (row) =>
      row.id !== p?.id &&
      row.name.toLowerCase() === name.trim().toLowerCase() &&
      row.rooms.some((r) => groups.includes(r.room))
  )
  const dirty =
    !p ||
    p.name !== name ||
    (p.about ?? '') !== about ||
    p.avatar !== avatar ||
    !!p.preview !== preview ||
    p.root !== root ||
    p.tool !== tool ||
    groups.join() !== p.rooms.map((r) => r.room).join()
  function change(fields: Partial<ProjectDraft>) {
    const next = { ...values, ...fields }
    update(next)
    remember(next)
  }
  async function toggle() {
    if (!p) {
      change({ enabled: !enabled })
      return
    }
    const result = await send({ op: 'toggle', ...projectKey(p) })
    const next = result?.catalog?.projects.find((row) => row.id === p.id)
    if (next) {
      change({ project: next, enabled: next.enabled })
    }
  }
  async function save() {
    const result = await send({
      op: 'save',
      previous: p && projectKey(p),
      name,
      avatar,
      root,
      tool,
      ...(tool === 'codex' && preview ? { preview } : {}),
      about,
      enabled,
      groups: groups.map((room) => ({
        room,
        revision: teams.find((t) => t.id === room)?.revision ?? 0,
      })),
    })
    if (result) {
      try {
        localStorage.setItem('agents-cowork.preferred-tool', tool)
      } catch {
        /* 本地偏好不可写 */
      }
      close(
        true,
        result.catalog?.projects.find((p) => p.id === result.savedId)
      )
    }
  }
  const cancel = () => close()
  const accessHint = target?.localOnly
    ? localize('仅用于本机试运行或个人群本地模式下已验证的项目工具。协作群不会公布此 Agent。')
    : tool === 'codex'
      ? localize('按需提取项目片段，仅使用当前群已授权的只读工具。')
      : localize('群问答只发送本轮文字，发送和公开答复前需本机确认，不附带项目文件或 MCP 工具。')
  const content = (
    <>
      <div className="project-fields">
        <div>
          <label htmlFor="project-name">Agent 名称</label>
          <div className="project-name">
            <input
              id="project-name"
              maxLength={24}
              placeholder="例如，文档助手"
              value={name}
              autoFocus={!p}
              disabled={busy}
              aria-invalid={!!duplicate}
              onChange={(e) => change({ name: e.target.value })}
            />
            <button
              className="project-face"
              aria-expanded={portraits}
              aria-label="更换头像"
              title="更换头像"
              onClick={() => showPortraits(!portraits)}
              disabled={busy}
            >
              <AgentAvatar name={name} portrait={avatar} className="portrait-preview" />
              <CaretDown size={12} />
            </button>
          </div>
          {portraits && (
            <div className="project-portraits">
              {avatars.map((a) => (
                <button
                  aria-label={'头像 ' + a}
                  aria-pressed={avatar === a}
                  key={a}
                  disabled={busy}
                  onClick={() => {
                    change({ avatar: a })
                    showPortraits(false)
                  }}
                >
                  <AgentAvatar name={name} portrait={a} className="portrait-preview" />
                </button>
              ))}
            </div>
          )}
          {duplicate && <small role="alert">该群已有同名的本机 Agent。</small>}
        </div>
        <div>
          <b>工作目录</b>
          <button
            className="project-folder"
            aria-label={root ? '更换目录' : '选择目录'}
            disabled={busy}
            onClick={async () => {
              const result = await send({ op: 'directory' })
              if (result?.path) {
                change({ root: result.path })
              }
            }}
          >
            <FolderSimple size={18} />
            <span title={root}>{root || '选择项目文件夹'}</span>
            <small>{root ? '更换' : '选择目录'}</small>
          </button>
          {p && p.root !== root && p.rooms.length > 0 && (
            <small>
              更换目录将影响此 Agent 加入的所有群。
              {p.rooms
                .map((r) => teams.find((t) => t.id === r.room)?.title ?? '已失效的群')
                .join('、')}
            </small>
          )}
        </div>
        <div>
          <b>使用的 AI 工具</b>
          <div className="project-choice">
            {target ? <ToolLabel tool={target} /> : <span>请选择工具</span>}
            {target && (
              <small className={target.ready ? 'project-ready' : ''}>{target.status}</small>
            )}
            {p && target && (
              <button
                disabled={busy}
                className="am-link"
                onClick={() => {
                  reportCheck('')
                  showConnection(true)
                }}
              >
                连接详情
                <CaretRight size={12} />
              </button>
            )}
            <span className="project-picker">
              <small>更换</small>
              <CaretDown size={14} />
              <select
                aria-label="使用的 AI 工具"
                value={tool}
                disabled={busy}
                onChange={(e) => change({ tool: e.target.value })}
              >
                {!target && <option value={tool}>请选择工具</option>}
                {list.map((t) => (
                  <option key={t.id} value={t.id} disabled={!t.enabled}>
                    {t.icon}
                    {t.label}
                    {!t.enabled ? ' · 已停用' : ''}
                  </option>
                ))}
              </select>
            </span>
          </div>
          {!target?.enabled && (
            <small className="project-warning">请在「AI 工具」中添加或启用工具。</small>
          )}
          {others.length > 0 && (
            <small>
              {localize('另有 {count} 个 Agent 使用此工具，目录和会话独立。').replace(
                '{count}',
                String(others.length)
              )}
            </small>
          )}
        </div>
        <label>
          <span>
            Agent 简介 <small>选填</small>
          </span>
          <textarea
            aria-label="Agent 简介"
            rows={2}
            maxLength={100}
            value={about}
            placeholder="例如，整理文档并核对更新内容"
            disabled={busy}
            onChange={(e) => change({ about: e.target.value.replace(/[\r\n]+/g, ' ') })}
          />
          <small>入群后其他成员可见。</small>
        </label>
        <div className="project-collaboration">
          <span>
            <b>开启协作</b>
            <small>{p ? '立即生效。关闭后保留已加入的群。' : '开启后可接收已加入群的任务。'}</small>
          </span>
          <button
            role="switch"
            aria-label="开启协作"
            aria-checked={enabled}
            disabled={
              busy || (!enabled && !list.some((t) => t.id === (p?.tool ?? tool) && t.enabled))
            }
            onClick={() => void toggle()}
          />
        </div>
        <button
          className="project-permissions"
          aria-label="加入的群"
          aria-haspopup="dialog"
          disabled={busy}
          onClick={() => showMemberships(true)}
        >
          <ShieldCheck size={19} />
          <span>
            <b>加入的群</b>
            <small>
              {tool === 'codex' && preview ? '只读分析时仅使用本次选中的资料' : accessHint}
            </small>
          </span>
          <small>{groups.length} 个群</small>
          <CaretRight size={15} />
        </button>
        {p && (
          <details className="project-trial">
            <summary>本机试运行</summary>
            <p>{dirty ? '请先保存修改。' : '按所选工具的权限运行，结果不会发到群里。'}</p>
            <textarea
              aria-label="试运行内容"
              maxLength={2400}
              value={question}
              onChange={(e) => write(e.target.value)}
            />
            <button
              disabled={dirty || busy || !target?.ready || !question.trim()}
              onClick={async () => {
                const result = await send({ op: 'try', ...projectKey(p), text: question })
                if (result?.run) {
                  close()
                  runs()
                }
                show(result?.message ?? '')
              }}
            >
              <Play size={14} />
              试运行
            </button>
            {answer && <pre>{answer}</pre>}
          </details>
        )}
      </div>
      {issue && <div role="alert">{issue}</div>}
      <footer>
        {p && (
          <>
            <button className="am-link" disabled={busy} onClick={() => showLinks(true)}>
              <Users size={16} />
              {groups.length} 个群
            </button>
            <button
              className="project-delete"
              aria-label="删除 Agent"
              title="删除 Agent"
              disabled={busy}
              onClick={async () => {
                if (await send({ op: 'delete', ...projectKey(p) })) {
                  close(true)
                }
              }}
            >
              <Trash size={17} />
            </button>
          </>
        )}
        <button disabled={busy} onClick={cancel}>
          取消
        </button>
        <button
          className="primary"
          disabled={
            busy ||
            !root ||
            !name.trim() ||
            !!duplicate ||
            !target ||
            (!target.enabled && p?.tool !== tool) ||
            !dirty
          }
          onClick={() => void save()}
        >
          {p ? '保存' : '创建 Agent'}
        </button>
      </footer>
      {memberships && (
        <GroupSelection
          draft={values}
          cancel={() => showMemberships(false)}
          apply={(patch) => {
            change(patch)
            showMemberships(false)
          }}
        />
      )}
      {links && p && (
        <Drawer centered title="已加入的群" close={() => showLinks(false)} busy={false}>
          <div className="project-fields">
            {p.rooms.map((r) => {
              const g = teams.find((t) => t.id === r.room)
              return (
                g && (
                  <button
                    key={r.room}
                    onClick={() => {
                      if (!dirty || window.confirm('离开将放弃未保存的修改，继续？')) {
                        navigation?.visit?.(r.room)
                      }
                    }}
                  >
                    {g.title} · {g.personal ? '个人群' : '协作群'} ›
                  </button>
                )
              )
            })}
          </div>
          <footer>
            <button
              onClick={() => {
                showLinks(false)
                showMemberships(true)
              }}
            >
              管理加入的群
            </button>
          </footer>
        </Drawer>
      )}
      {connection && target && (
        <Drawer centered title="连接详情" close={() => showConnection(false)} busy={false}>
          <div className="project-fields">
            <ToolLabel tool={target} />
            <strong>{target.status}</strong>
            <small>{target.detail}</small>
            <span>使用此连接的 Agent · {others.length + Number(p?.tool === tool)}</span>
            {navigation && (
              <>
                <button
                  disabled={busy}
                  onClick={async () => {
                    reportCheck('检测中…')
                    reportCheck(await navigation.probe(target.connectionId))
                  }}
                >
                  检查连接
                </button>
                {testResult && <span role="status">{testResult}</span>}
                <button
                  disabled={busy}
                  onClick={() => {
                    if (!dirty || window.confirm('离开将放弃未保存的修改，继续？')) {
                      navigation.settings(target.connectionId)
                    }
                  }}
                >
                  工具设置
                </button>
              </>
            )}
            <p>{accessHint}</p>
          </div>
          <footer>
            <button onClick={() => showConnection(false)}>关闭</button>
          </footer>
        </Drawer>
      )}
    </>
  )
  if (!p) {
    return (
      <Drawer centered title="新建 Agent" close={cancel} busy={busy}>
        {content}
      </Drawer>
    )
  }
  return (
    <section className="project-detail" aria-label="Agent 详情">
      <div className="project-detail-title">
        <h2>Agent 详情</h2>
        <button className="am-link" aria-label="关闭详情" disabled={busy} onClick={cancel}>
          <X size={18} />
        </button>
      </div>
      {content}
    </section>
  )
}

const cloudTarget = { kind: 'a2a', source: 'remote' } as const
export function CloudForm({
  id,
  library,
  close,
  back,
}: {
  id: Provider
  library: Controls
  close: () => void
  back?: () => void
}) {
  const [current] = useState(() => library.catalog?.cloud.find((c) => c.provider === id))
  const [model, change] = useState(current?.model ?? (id === 'doubao' ? '' : providers[id].example))
  const [entered, validate] = useState<'empty' | 'invalid' | 'valid'>('empty')
  const validModel = /^[a-zA-Z0-9._:/-]{1,128}$/.test(model.trim())
  const token = useRef<HTMLInputElement>(null)
  const [network, route] = useState<ProxyDraft>({
    mode: current?.proxy.mode ?? 'off',
    address: current?.proxy.mode === 'manual' ? current.proxy.address : '',
  })
  const choice = selectedProxy(cloudTarget, network)
  const provider = providers[id]
  const { busy, issue, send } = library
  async function save() {
    if (!choice || !token.current) {
      return
    }
    const key = token.current.value.trim()
    token.current.value = ''
    validate('empty')
    const result = await send({
      op: 'cloud',
      provider: id,
      revision: current?.revision,
      model,
      proxy: choice,
      token: key || undefined,
    })
    if (result) {
      close()
    }
  }
  return (
    <Drawer title={localize(provider.name) + ' · 云端连接'} close={close} busy={busy} back={back}>
      <div className="project-fields">
        <p>使用服务商自己的 API Key。保存只更新本机加密配置，测试连接会发送一条固定的测试消息。</p>
        <label>
          服务地址<code>{provider.host}</code>
        </label>
        <label>
          模型或接入点 ID
          <input
            maxLength={128}
            value={model}
            onChange={(e) => change(e.target.value)}
            aria-invalid={!!model && !validModel}
            placeholder={localize(provider.example)}
          />
        </label>
        <label>
          API Key
          <input
            type="password"
            autoComplete="new-password"
            maxLength={8192}
            ref={token}
            aria-invalid={entered === 'invalid'}
            onChange={(e) => {
              const value = e.currentTarget.value.trim()
              validate(!value ? 'empty' : /^[!-~]+$/.test(value) ? 'valid' : 'invalid')
            }}
            placeholder={current ? '留空沿用已保存的凭据' : '仅在本机保存'}
          />
        </label>
        {entered === 'invalid' && <small role="alert">API Key 不能包含空格或非英文符号。</small>}
        <ProxyFields target={cloudTarget} value={network} change={route} compact />
        <small>
          修改模型、凭据或代理后请重新测试。此连接仅用于本机试运行和经过你逐次确认的公开问答。
        </small>
      </div>
      {issue && <div role="alert">{issue}</div>}
      <footer>
        {current && (
          <button
            className="project-delete"
            disabled={busy}
            onClick={async () => {
              if (await send({ op: 'removeCloud', provider: id, revision: current.revision })) {
                close()
              }
            }}
          >
            删除连接
          </button>
        )}
        <button onClick={close} disabled={busy}>
          取消
        </button>
        <button
          className="primary"
          disabled={
            busy ||
            !validModel ||
            !choice ||
            entered === 'invalid' ||
            (!current && entered !== 'valid')
          }
          onClick={() => void save()}
        >
          保存连接
        </button>
      </footer>
    </Drawer>
  )
}
export function ExecutionTimes({ groups }: { groups: AgentState['groups'] }) {
  const [times, show] = useState<LibraryResult['times']>()
  useEffect(() => {
    let live = true
    const refresh = () =>
      void window.desk
        .projects({ op: 'times' })
        .then((r) => {
          if (live) {
            show(r.times)
          }
        })
        .catch(() => {})
    refresh()
    const timer = setInterval(refresh, 10000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [])
  if (!times?.length) {
    return null
  }
  return (
    <details className="model-list">
      <summary>项目问答耗时 · {times.length}</summary>
      {times.map((t) => (
        <div key={t.question + t.ref}>
          <small>
            {groups.find((g) => g.id === t.room)?.title} · {new Date(t.at).toLocaleString()}
          </small>
          <Duration value={t} />
        </div>
      ))}
    </details>
  )
}

export type JoinPick = Pick<Project, 'id' | 'revision'>
export function GroupAgents({
  personal,
  room,
  picks,
  setPicks,
  board,
  label,
  ask,
  edit,
  manage,
}: {
  personal?: boolean
  room?: { id: string; revision?: number }
  picks: JoinPick[]
  setPicks: (rows: JoinPick[]) => void
  board?: ForumView
  label?: (id: string) => string
  ask?: (key: string) => void
  edit?: (cmd: ForumCommand) => Promise<void>
  manage?: (project?: string) => void
}) {
  const library = useLibrary(true)
  const [state, setState] = useState<AgentState>()
  const [draft, setDraft] = useState<ProjectDraft>()
  const [error, warn] = useState('')
  const [adding, expand] = useState(!room)
  useEffect(() => {
    let live = true
    window.desk
      .agents({ op: 'status' })
      .then((r) => {
        if (live) {
          setState(r.state)
        }
      })
      .catch(() => {
        if (live) {
          warn('无法读取 AI 工具')
        }
      })
    return () => {
      live = false
    }
  }, [])
  const catalog = library.catalog
  const list = catalog && state ? tools(state, catalog) : []
  const existing = catalog?.projects.filter((p) => p.rooms.some((g) => g.room === room?.id)) ?? []
  const limit = 8 - existing.length
  const supports = (tool?: ProjectTool) =>
    tool &&
    ('noGroups' in tool && tool.noGroups
      ? '不支持群聊'
      : tool.localOnly && !(board?.local ?? personal)
        ? '仅限个人群本地模式'
        : '')
  const compatible = list.filter((t) => !supports(t))
  async function join() {
    if (!room?.revision) {
      return
    }
    const saved = await library.send({
      op: 'join',
      room: room.id,
      revision: room.revision,
      projects: picks,
    })
    if (saved) {
      setPicks([])
      expand(false)
    }
  }
  return (
    <section className="group-agents">
      <div>
        <strong>{board ? '群内 Agent · ' + board.agents.length : '我的 Agent'}</strong>
        {room && (
          <button type="button" disabled={board?.paused} onClick={() => expand(!adding)}>
            {adding ? '收起' : '添加 Agent'}
          </button>
        )}
      </div>
      {board?.agents.map((a) => {
        const local = a.device === board.self
        const ready = !board.paused && a.enabled && (!local || a.ready)
        const project = local ? catalog?.projects.find((p) => p.id === a.projectId) : undefined
        return (
          <details key={keyOf(a)}>
            <summary>
              <AgentAvatar name={a.name} portrait={a.avatar} available={!!ready} />
              <b>{a.name}</b>
              <small>
                {local ? '本机' : label?.(a.device)} · {a.engine ?? 'Codex'}
              </small>
            </summary>
            <p>{a.about}</p>
            {project && <p>{project.root}</p>}
            <p>
              {board.paused
                ? '本群已暂停'
                : !a.enabled
                  ? '已暂停'
                  : !ready
                    ? '工具未就绪'
                    : board.local
                      ? '本地模式 · 逐次确认'
                      : '本群只读分析'}
            </p>
            <div>
              <button type="button" disabled={!ready} onClick={() => ask?.(keyOf(a))}>
                指派任务
              </button>
              {local && (
                <>
                  <button type="button" onClick={() => manage?.(a.projectId)}>
                    编辑
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (window.confirm('将「' + a.name + '」移出本群？其他群不受影响。')) {
                        void edit?.({ op: 'remove', room: board.room, ref: a.ref }).catch((e) =>
                          warn(e.message)
                        )
                      }
                    }}
                  >
                    移出
                  </button>
                </>
              )}
            </div>
          </details>
        )
      })}
      {adding && (
        <>
          <div>
            <small>
              可多选 · {picks.length}/{limit}
            </small>
            <button
              type="button"
              disabled={!state || !catalog || library.busy}
              onClick={() => {
                if (state) {
                  setDraft({
                    ...newDraft({ state, library, runs: () => {} }, compatible),
                    enabled: true,
                    teams: [],
                  })
                }
              }}
            >
              新建 Agent
            </button>
          </div>
          <div className="join-options">
            {catalog?.projects.map((p) => {
              const checked = picks.some((k) => k.id === p.id)
              const tool = list.find((t) => t.id === p.tool)
              const reason = existing.includes(p)
                ? '已加入'
                : supports(tool)
                  ? supports(tool)
                  : !p.enabled
                    ? '已暂停'
                    : state && !tool?.enabled
                      ? '工具不可用'
                      : ''
              return (
                <label key={p.id}>
                  <input
                    type="checkbox"
                    disabled={library.busy || (!checked && (!!reason || picks.length >= limit))}
                    checked={checked}
                    onChange={() =>
                      setPicks(
                        checked ? picks.filter((k) => k.id !== p.id) : [...picks, projectKey(p)]
                      )
                    }
                  />
                  <AgentAvatar name={p.name} portrait={p.avatar} />
                  <b>{p.name}</b>
                  <small>{reason || tool?.label}</small>
                </label>
              )
            })}
          </div>
          {room && (
            <button
              type="button"
              disabled={library.busy || !room.revision || !picks.length || board?.paused}
              onClick={() => void join()}
            >
              确认添加到本群
            </button>
          )}
          {draft &&
            createPortal(
              <ProjectForm
                draft={draft}
                remember={() => {}}
                close={(_, p) => {
                  setDraft(undefined)
                  if (p?.enabled && picks.length < limit) {
                    setPicks([...picks, projectKey(p)])
                  }
                }}
                list={compatible}
                library={library}
                runs={() => {}}
              />,
              document.body
            )}
        </>
      )}
      {(error || library.issue) && <p role="alert">{error || library.issue}</p>}
    </section>
  )
}
