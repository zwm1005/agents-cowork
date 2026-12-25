import { useState } from 'react'
import {
  ArrowClockwise,
  CaretRight,
  CheckCircle,
  Clock,
  FolderLock,
  HandPalm,
  LinkSimple,
  ShieldCheck,
  WifiSlash,
  XCircle,
} from '@phosphor-icons/react'
import { label } from '../language'
import {
  desktops,
  providers,
  type Connection,
  type DesktopState,
  type Catalog,
} from '../forum/catalog'
import type { ManagedAgent } from './management'
import {
  Activity,
  Mark,
  DesktopMark,
  ModelMark,
  Hint,
  describe,
  statusOf,
  canProbe,
  needsProxyChoice,
  type Controls,
} from './settings-shared'
import { ProxyChip, RouteChip } from './settings-proxy'

type Source =
  | { type: 'program'; agent: ManagedAgent }
  | { type: 'desk'; desk: DesktopState }
  | { type: 'model'; model: Connection }
type Tool = Source & {
  id: string
  name: string
  description: string
  status: string
  connected: boolean
  checkable: boolean
  usage: string[]
}

export function deskStatus(d: DesktopState) {
  if (!d.registered) {
    return label('未配置')
  }
  if (!d.connected) {
    return label('待连接')
  }
  return label(d.busy ? '处理中' : d.ready ? '可接单' : '已连接 · 未接单')
}

function attached(catalog: Catalog | undefined, id: string) {
  return catalog?.projects.filter((p) => p.tool === id).map((p) => p.name) ?? []
}

export function catalogRows(ui: Controls): Tool[] {
  const { state, library } = ui
  const catalog = library?.catalog
  const rows: Tool[] = state.agents.map((a) => {
    const paused = state.rollout?.programs === false && !['desktop', 'remote'].includes(a.source)
    const connected =
      a.enabled &&
      !paused &&
      !needsProxyChoice(a) &&
      (a.kind !== 'a2a' || (state.outbound && a.remote?.status === 'verified')) &&
      (a.status === 'localOnly' || a.status === 'ready' || a.status === 'verified')
    const usage = attached(
      catalog,
      a.source === 'desktop' && a.kind === 'codex' ? 'codex' : a.agentRef
    )
    return {
      type: 'program',
      agent: a,
      id: a.agentRef,
      name: a.label,
      description: describe(a),
      status: paused ? label('已暂停') : statusOf(a, state.outbound),
      connected,
      checkable: !paused && canProbe(a, state.outbound),
      usage,
    }
  })
  for (const d of catalog?.desktops ?? []) {
    if (d.registered) {
      rows.push({
        type: 'desk',
        desk: d,
        id: d.id,
        name: desktops[d.id],
        description: label('桌面版 · 本机 MCP'),
        status: deskStatus(d),
        connected: d.connected,
        checkable: true,
        usage: attached(catalog, d.id),
      })
    }
  }
  for (const c of catalog?.cloud ?? []) {
    rows.push({
      type: 'model',
      model: c,
      id: c.provider,
      name: label(providers[c.provider].name),
      description: c.model,
      status: label(!c.enabled ? '已停用' : c.verified ? '已连接' : '待检测'),
      connected: c.enabled && c.verified,
      checkable: c.enabled,
      usage: attached(catalog, c.provider),
    })
  }
  return rows
}

export function ToolMark({ tool, large }: { tool: Tool; large?: boolean }) {
  if (tool.type === 'program') {
    return <Mark agent={tool.agent} large={large} />
  }
  return tool.type === 'desk' ? (
    <DesktopMark id={tool.desk.id} large={large} />
  ) : (
    <ModelMark id={tool.model.provider} large={large} />
  )
}

function ToolRoute({ tool, ui }: { tool: Tool; ui: Controls }) {
  const { open, busy, library, state } = ui
  if (tool.type === 'program') {
    const agent = tool.agent
    const paused =
      state.rollout?.programs === false && !['desktop', 'remote'].includes(agent.source)
    return (
      <ProxyChip
        agent={agent}
        disabled={busy || paused}
        edit={() => open({ type: 'proxy', agent })}
      />
    )
  }
  if (tool.type === 'model') {
    return (
      <RouteChip
        name={tool.name}
        route={tool.model.proxy}
        edit={() => open({ type: 'add', provider: tool.model.provider })}
        disabled={busy || !!library?.busy}
      />
    )
  }
  return (
    <span className="am-local-route" title="连接仅在本机进行，联网方式由桌面应用管理。">
      <LinkSimple size={16} />
      本机 MCP
    </span>
  )
}

export function Instances({ ui, select }: { ui: Controls; select(id: string): void }) {
  const [filter, filterBy] = useState('')
  const tools = catalogRows(ui)
  const query = filter.trim().toLowerCase()
  const visible = tools.filter((t) =>
    [
      t.name,
      t.description,
      t.status,
      ...t.usage,
      t.type === 'program'
        ? [t.agent.workspace, t.agent.remote?.endpoint, t.agent.path].join(' ')
        : t.type === 'model'
          ? label('云端模型')
          : 'MCP',
      t.connected ? label('已接入') : '',
    ]
      .join(' ')
      .toLowerCase()
      .includes(query)
  )
  return (
    <div className="am-instances">
      <div className="am-filter-line">
        <span>{query ? <>{visible.length} 个匹配结果</> : <>共 {tools.length} 个工具</>}</span>
        <input
          type="search"
          aria-label={ui.library ? '筛选 AI 工具' : '筛选 Agent'}
          placeholder="搜索名称、工具或目录"
          value={filter}
          onChange={(e) => filterBy(e.target.value)}
        />
      </div>
      <div className="am-instance-head">
        <span>名称与来源</span>
        <span>连接状态</span>
        <span>网络代理</span>
      </div>
      {!visible.length && <p role="status">{query ? '没有匹配的工具' : '没有可用的 AI 工具'}</p>}
      {visible.map((tool) => {
        const groups = ui.state.groups.filter((g) => g.agentRef === tool.id)
        const extra = [
          tool.type === 'program' && tool.agent.kind !== 'a2a'
            ? tool.agent.workspace?.split(/[\\/]/).pop()
            : undefined,
          tool.type === 'model'
            ? label('云端模型')
            : tool.type === 'desk' && tool.connected
              ? tool.status
              : undefined,
          tool.usage.length ? tool.usage.length + ' Agent' : '',
          groups.length ? groups.length + label(' 个群使用') : '',
        ]
          .filter(Boolean)
          .join(' · ')
        return (
          <div className="am-instance-row" key={tool.id}>
            <button type="button" className="am-instance" onClick={() => select(tool.id)}>
              <ToolMark tool={tool} />
              <span className="am-stack">
                <strong>{tool.name}</strong>
                <small>{tool.description}</small>
                {extra && (
                  <small
                    className="am-usage"
                    title={[...tool.usage, ...groups.map((g) => g.title)].join('、')}
                  >
                    {extra}
                  </small>
                )}
              </span>
              <Activity
                value={
                  tool.connected && tool.status !== label('仅本机') ? label('已接入') : tool.status
                }
              />
            </button>
            <ToolRoute tool={tool} ui={ui} />
          </div>
        )
      })}
    </div>
  )
}

export function Usage({ names }: { names: string[] }) {
  return names.length > 0 ? (
    <div className="am-users">
      <h3>使用此工具的 Agent</h3>
      <div className="am-features">
        {names.map((name, i) => (
          <span key={i}>{name}</span>
        ))}
      </div>
    </div>
  ) : null
}

export function ConnectionDetail({
  tool,
  ui,
  leave,
}: {
  tool: Exclude<Tool, { type: 'program' }>
  ui: Controls
  leave(): void
}) {
  const [notice, show] = useState('')
  const library = ui.library!
  const { busy, send } = library
  const model = tool.type === 'model' ? tool.model : undefined
  const desk = tool.type === 'desk' ? tool.desk : undefined
  async function test() {
    show('')
    if (model) {
      const result = await send({ op: 'test', provider: model.provider, revision: model.revision })
      if (result) {
        show('连接测试通过。')
      }
    } else {
      const result = await send({ op: 'catalog' }, true)
      if (result?.catalog) {
        show('已刷新本机连接状态。')
      }
    }
  }
  async function configure(enable: boolean) {
    show('')
    if (desk) {
      const result = await send({ op: 'desktop', id: desk.id, enable })
      if (result) {
        if (!enable) {
          leave()
        } else {
          show(result.message ?? '')
        }
      }
    }
    if (model) {
      await send({ op: 'enableCloud', provider: model.provider, revision: model.revision })
    }
  }
  return (
    <section className="am-card am-detail">
      <div className="am-line am-intro">
        <ToolMark tool={tool} large />
        <span className="am-stack">
          <h2>{tool.name}</h2>
          <small>{model ? '云端模型' : tool.description}</small>
        </span>
        {model && (
          <button
            role="switch"
            aria-label={tool.name + ' 启用状态'}
            aria-checked={model.enabled}
            disabled={busy}
            onClick={() => void configure(!model.enabled)}
          >
            {model.enabled ? '已启用' : '已停用'}
          </button>
        )}
      </div>
      <div className="am-content">
        <dl>
          <dt>连接状态</dt>
          <dd>
            <Activity value={tool.connected ? label('已接入') : tool.status} />
          </dd>
          {desk && (
            <>
              <dt>接单会话</dt>
              <dd>{desk.connected ? tool.status : label('未启动')}</dd>
              <dt>接入协议</dt>
              <dd>MCP · stdio</dd>
            </>
          )}
          {model && (
            <>
              <dt>服务地址</dt>
              <dd>
                <code>{providers[model.provider].host}</code>
              </dd>
              <dt>模型 ID</dt>
              <dd>
                <code>{model.model}</code>
              </dd>
              <dt>身份验证</dt>
              <dd>API Key</dd>
            </>
          )}
          <dt>网络代理</dt>
          <dd>
            <ToolRoute tool={tool} ui={ui} />
          </dd>
        </dl>
        {desk ? (
          <Hint>
            {!desk.connected && <>将复制的 MCP 配置导入 {tool.name} 并打开协作。请勿分享配置。</>}
            {!desk.ready && !desk.busy && (
              <>在桌面助手中新建会话，让它调用 cowork_wait 等待任务。空闲返回后可继续等待。</>
            )}
            {desk.ready && <>助手正在等待任务。每次公开答复仍需你确认。</>}
            {desk.busy && <>正在处理任务，结束后可以继续接单。</>}
          </Hint>
        ) : (
          <Hint>测试连接会发送一条固定消息，可能产生费用。保存配置不会发送请求。</Hint>
        )}
        <Usage names={tool.usage} />
        {notice && <p role="status">{label(notice)}</p>}
      </div>
      <div className="am-buttons am-foot">
        {desk && (
          <button
            className="am-link am-remove"
            disabled={busy}
            onClick={() => void configure(false)}
          >
            撤销连接
          </button>
        )}
        <button disabled={busy || (!!model && !model.enabled)} onClick={() => void test()}>
          <ArrowClockwise size={16} />
          {model ? '测试连接' : '刷新状态'}
        </button>
        {model ? (
          <button
            className="primary"
            disabled={busy}
            onClick={() => ui.open({ type: 'add', provider: model.provider })}
          >
            编辑连接
          </button>
        ) : (
          <button disabled={busy} onClick={() => void configure(true)}>
            复制配置
          </button>
        )}
      </div>
    </section>
  )
}

const checks = [
  ['files', '只读文件及工具限制', '检查隔离工具及项目挂载', FolderLock],
  ['history', '临时会话与指令来源', '检查个人配置及 Codex 版本', Clock],
  ['network', '沙箱网络关闭', '检查沙箱网络设置', WifiSlash],
  ['temporary', '独立临时目录', '检查临时目录权限', ShieldCheck],
] as const
export function ReaderProtection({
  agent,
  library,
}: {
  agent: ManagedAgent
  library: NonNullable<Controls['library']>
}) {
  const key = agent.agentRef + ':' + agent.revision
  const info = library.diagnosis?.key === key ? library.diagnosis : undefined
  const data = info?.result
  const failed = checks.filter(([k]) => data?.[k] === false)
  const passed = checks.every(([k]) => data?.[k] === true) && !data?.error
  const summary = info?.pending
    ? '检查中…'
    : !data
      ? '未检测'
      : passed
        ? '全部通过'
        : failed.length
          ? '未通过'
          : '检查未完成'
  return (
    <section className="am-protection" aria-label="只读协作自检">
      <div className="am-line">
        <HandPalm weight="fill" size={22} color="#3572ce" />
        <h3 className="am-stack">协作保护</h3>
        <button
          type="button"
          className="am-link"
          disabled={!agent.enabled || agent.status === 'checking' || library.busy}
          onClick={() => void library.diagnose(key)}
        >
          <ArrowClockwise size={14} />
          {info ? '重新检查' : '运行自检'}
        </button>
      </div>
      <details>
        <summary>
          <CaretRight size={14} />
          <strong role="status">{label(summary)}</strong>
          {data && (
            <small>
              {new Date(data.at).toLocaleString()} · {data.platform}
            </small>
          )}
        </summary>
        {checks.map(([k, title, help, Icon]) => {
          const value = data?.[k]
          return (
            <details key={k} className="am-check">
              <summary>
                <Icon size={17} />
                {label(title)}
                {value === true ? (
                  <CheckCircle size={17} color="#078360" />
                ) : value === false ? (
                  <XCircle size={17} color="#bc3d3b" />
                ) : null}
                <small>{value === true ? '通过' : value === false ? '未通过' : '未检测'}</small>
              </summary>
              <p>{label(help)}</p>
            </details>
          )
        })}
      </details>
      {data?.error && <p>{label(data.error)}</p>}
      {failed.length > 0 && <p>{failed.map(([, , help]) => label(help)).join(' · ')}</p>}
      <small>仅检查本次 Codex 会话的隔离设置，不发送模型请求，不读取项目内容。</small>
    </section>
  )
}
