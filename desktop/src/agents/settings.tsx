import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { GroupAvatar } from '../avatars'
import { groupModeNames } from '../protocol'
import { label as uiText } from '../language'
import { runErrorHint } from '../auto-errors'
import { createPortal } from 'react-dom'
import {
  ArrowClockwise,
  ArrowLeft,
  ArrowSquareIn,
  ArrowSquareOut,
  Bell,
  CaretRight,
  CheckCircle,
  ClockCounterClockwise,
  Cpu,
  Plugs,
  Desktop,
  DeviceMobile,
  FolderSimple,
  Globe,
  LockKey,
  Play,
  Plus,
  Trash,
  UsersThree,
  X,
} from '@phosphor-icons/react'
import type { AgentCommand, AgentResponse, AgentState, ManagedAgent } from './management'
import {
  accessList,
  Activity,
  canDelegate,
  canProbe,
  capabilities,
  claudeRouteInfo,
  describe,
  Hint,
  Mark,
  needsProxyChoice,
  runLabels,
  statusOf,
  tabs,
  type Controls,
  type Draft,
  type Tab,
} from './settings-shared'
import { ReaderProtection, Usage, ConnectionDetail, catalogRows, Instances } from './tool-catalog'
import { Projects, useLibrary, ExecutionTimes } from '../forum/projects'
import { Editor } from './settings-forms'
import { ProxyChip } from './settings-proxy'
import './settings.css'

const openEvent = 'cowork:agent-settings'
const closeEvent = 'cowork:close-agent-settings'
export function closeAgentManager() {
  window.dispatchEvent(new Event(closeEvent))
}
export function openAgentManager(tab: Tab = 'agents', groupId?: string, project?: string) {
  window.dispatchEvent(new CustomEvent(openEvent, { detail: { tab, groupId, project } }))
}
const icons = {
  agents: Cpu,
  groups: UsersThree,
  phone: DeviceMobile,
  approvals: Bell,
  runs: ClockCounterClockwise,
}
const descriptions = {
  agents: '管理本机和远程 Agent、群工具和手机访问权限。',
  groups: '选择本机为各群提供的只读 MCP 工具。群主可在群设置中更改执行模式。',
  phone: '本机程序按工作区授权，远程服务只授予文字发送权限。',
  approvals: '核对请求来源、操作范围和将发往远程服务的完整文字。',
  runs: '查看任务进度和结果。状态未知时，请先核对原任务，避免重复提交。',
}

function Empty({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="am-empty">
      <CheckCircle size={32} weight="light" />
      <strong>{title}</strong>
      <p>{children}</p>
    </div>
  )
}
const errors: Record<string, string> = {
  WORKSPACE_BUSY: '工作区正在使用，请等待原任务结束。',
  OUTBOUND_DENIED: '发送未获批准或确认已超时，未向远端发送文字。',
  ANALYSIS: '只读分析未完成，请核对项目目录和隔离能力。',
  UNAVAILABLE: '授权或连接已失效，请重新检测 Agent。',
  NOT_CONFIRMED: '任务结果尚未确认，请先核对原任务。',
  STOP_UNCONFIRMED: '尚未确认任务已停止，请核对原任务状态。',
  RESERVATION: '无法登记任务，请检查本机存储。',
  JOURNAL: '无法保存任务状态，请检查本机存储并核对原任务。',
  INTERRUPTED: '上次退出时任务尚未完成，请先核对执行结果。',
}
function Runs({ ui, agentRef }: { ui: Controls; agentRef?: string }) {
  const { state, busy, send, open } = ui
  const [selected, setSelected] = useState('')
  const [source, setSource] = useState('')
  const [status, setStatus] = useState('')
  const records = state.runs.filter(
    (r) =>
      (!agentRef || r.agentRef === agentRef) &&
      (!selected || selected === r.agentRef) &&
      (!status || status === r.state) &&
      (!source || source === r.entry)
  )
  const agents = new Map(state.runs.map((r) => [r.agentRef, r.label]))
  return (
    <>
      {!agentRef &&
        state.holds?.map((item) => (
          <div className="am-row am-card" key={item.id}>
            <span className="am-stack">
              <strong>{item.label} · 工作区仍被占用</strong>
              <small>
                {new Date(item.at).toLocaleString('zh-CN')} · 宿主进程 {item.pid} ·
                请先核实写入已停止
              </small>
            </span>
            <button
              disabled={busy}
              onClick={() => void send({ op: 'confirmStopped', id: item.id })}
            >
              核对占用
            </button>
          </div>
        ))}
      {!agentRef && (
        <div className="am-filters">
          <select
            aria-label="按 Agent 筛选"
            value={selected}
            onChange={(e) => setSelected(e.target.value)}
          >
            <option value="">全部 Agent</option>
            {[...agents].map(([ref, name]) => (
              <option key={ref} value={ref}>
                {name}
              </option>
            ))}
          </select>
          <select
            aria-label="按来源筛选"
            value={source}
            onChange={(e) => setSource(e.target.value)}
          >
            <option value="">全部来源</option>
            <option value="local">本机试运行</option>
            <option value="group">群私信</option>
            <option value="phone">手机</option>
          </select>
          <select
            aria-label="按任务状态筛选"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="">全部状态</option>
            {Object.entries(runLabels).map(([v, k]) => (
              <option key={v} value={v}>
                {k}
              </option>
            ))}
          </select>
        </div>
      )}
      {!records.length ? (
        <Empty title={state.runs.length && !agentRef ? '没有匹配的记录' : '还没有执行记录'}>
          {state.runs.length && !agentRef
            ? '请调整筛选条件。'
            : '试运行或处理任务后，可以在这里查看进度。'}
        </Empty>
      ) : (
        <div className="am-table">
          {records.map((r) => {
            const agent = state.agents.find((a) => a.agentRef === r.agentRef)
            const claude = agent?.kind === 'claude' ? claudeRouteInfo(agent) : undefined
            const authHint = r.state === 'authRequired' && claude?.auth
            const error =
              r.error &&
              (Object.hasOwn(errors, r.error)
                ? errors[r.error]
                : claude
                  ? '操作未完成，请核对模型服务。'
                  : (runErrorHint(r.error) ?? '操作未完成，请检查连接和授权。'))
            return (
              <div className="am-run" key={r.runId}>
                <div className="am-line">
                  <Mark agent={agent} />
                  <span className="am-stack">
                    <strong>{r.label}</strong>
                    <small>
                      {r.source} · {new Date(r.at).toLocaleString('zh-CN')}
                    </small>
                  </span>
                  <Activity value={runLabels[r.state]} />
                </div>
                {r.timing && (
                  <details>
                    <summary>
                      总用时{' '}
                      {(
                        Object.values(r.timing.durations).reduce((sum, n) => sum + n, 0) / 1000
                      ).toFixed(2)}{' '}
                      秒{r.state !== 'completed' ? ' · 结束于' + runLabels[r.timing.last] : ''}
                    </summary>
                    {Object.entries(r.timing.durations).map(([key, ms]) => (
                      <small key={key}>
                        {runLabels[key as keyof typeof runLabels]} {(ms / 1000).toFixed(2)} 秒　
                      </small>
                    ))}
                  </details>
                )}
                {authHint ? (
                  <Hint warn>{authHint}</Hint>
                ) : (
                  error && <div className="am-bad">{error}</div>
                )}
                {r.answer && !authHint && (
                  <details>
                    <summary>查看回复</summary>
                    <div className="am-text">{r.answer}</div>
                  </details>
                )}
                {(r.canCancel || r.canQuery || r.canSupplement) && (
                  <div className="am-buttons">
                    {r.canCancel && (
                      <button
                        disabled={busy}
                        onClick={() => void send({ op: 'cancel', runId: r.runId })}
                      >
                        申请取消
                      </button>
                    )}
                    {r.canQuery && (
                      <button
                        disabled={busy}
                        onClick={() => void send({ op: 'query', runId: r.runId })}
                      >
                        查询状态
                      </button>
                    )}
                    {agent && !needsProxyChoice(agent) && r.canSupplement && (
                      <button
                        disabled={busy}
                        onClick={() => open({ type: 'trial', agent, run: r })}
                      >
                        补充文字
                      </button>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}

function Approvals({ ui }: { ui: Controls }) {
  const { state, busy, send } = ui
  const [now, tick] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => tick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  if (!state.approvals.length) {
    return <Empty title="当前没有待审批的请求">本机工具请求会显示在这里。</Empty>
  }
  return (
    <div className="am-cards">
      {state.approvals.map((p) => {
        const { approvalId, runId } = p
        const remote = p.action === 'outboundText'
        const seconds = Math.ceil((p.expires - now) / 1000)
        return (
          <section key={approvalId} className="am-approval am-card">
            <div className="am-line">
              <Mark agent={state.agents.find((a) => a.agentRef === p.agentRef)} />
              <span className="am-stack">
                <strong>{remote ? '确认发送到远程 Agent' : '确认本机工具操作'}</strong>
                <small>
                  {p.label} · {p.source}
                </small>
              </span>
              <Activity value={seconds > 0 ? '待审批 · ' + seconds + ' 秒' : '已过期'} />
            </div>
            {remote ? (
              <div className="am-request">
                <div className="am-line">
                  <Globe size={16} />
                  <bdi>{p.destination}</bdi>
                </div>
                <div className="am-text">{p.text}</div>
              </div>
            ) : (
              <div className="am-diff">
                {p.summary.split('\n').map((line, i) => (
                  <div
                    key={i}
                    className={
                      line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : ''
                    }
                  >
                    {line || ' '}
                  </div>
                ))}
              </div>
            )}
            <div className="am-sticky">
              <Hint>
                {remote
                  ? '仅发送上面这段文字，不附带文件、目录或本机会话历史。'
                  : '本次允许仅对上述工具请求生效。'}
              </Hint>
              <div className="am-buttons">
                <button
                  disabled={busy || seconds <= 0}
                  onClick={() => void send({ op: 'decide', runId, approvalId, decision: 'deny' })}
                >
                  拒绝
                </button>
                <button
                  className="primary"
                  disabled={busy || seconds <= 0}
                  onClick={() =>
                    void send({ op: 'decide', runId, approvalId, decision: 'allowOnce' })
                  }
                >
                  仅本次允许
                </button>
              </div>
            </div>
          </section>
        )
      })}
    </div>
  )
}

type Nav = (tab: Tab, id?: string) => void
function GroupAccess({ ui, id, go }: { ui: Controls; id?: string; go: Nav }) {
  const { state, open } = ui
  const group = state.groups.find((g) => g.id === id) ?? state.groups[0]
  if (!group) {
    return <Empty title="尚未加入协作群">创建或加入群聊后，可以选择只读工具。</Empty>
  }
  return (
    <>
      <div className="am-row am-card">
        <GroupAvatar room={group} />
        <span className="am-stack">
          <strong>群项目目录</strong>
          <code>{group.root}</code>
        </span>
        <select
          aria-label="选择协作群"
          value={group.id}
          onChange={(e) => go('groups', e.target.value)}
        >
          {state.groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.title}
            </option>
          ))}
        </select>
      </div>
      <div className="am-row am-card">
        <span className="am-stack">
          <strong>
            {group.personal ? '个人群' : '协作群'} · {uiText(groupModeNames[group.mode ?? 'off'])}
          </strong>
          <small>群主在群设置中统一管理执行模式。</small>
        </span>
      </div>
      <div className="am-row am-card">
        <span className="am-stack">
          <strong>只读 MCP 工具</strong>
          <small>
            {group.mcp
              ? group.mcp.server + ' · ' + group.mcp.tools.map((t) => t.name).join('、')
              : '未选择工具'}
          </small>
          <small>
            {group.mode === 'read'
              ? '对本群所有成员的只读请求生效。服务配置仅保存在本机。'
              : '当前模式不会调用只读 MCP 工具。'}
          </small>
        </span>
        <button
          disabled={!group.revision || (group.mode !== 'read' && !group.mcp)}
          onClick={() => open({ type: 'tools', group })}
        >
          管理工具
        </button>
      </div>
    </>
  )
}
function Phones({ ui, id, go }: { ui: Controls; id?: string; go: Nav }) {
  const { state, open } = ui
  const { connected, devices } = state.phone
  const targets = state.phone.targets.filter((t) =>
    state.agents.some((a) => a.agentRef === t.agentRef && canDelegate(a, state.outbound))
  )
  const device = devices.find((d) => d.id === id) ?? devices[0]
  if (state.rollout?.phone === false) {
    return <Empty title="手机 Agent 接入已暂停">原有配对和手机服务可继续使用。</Empty>
  }
  if (!connected || !device) {
    return (
      <Empty title={connected ? '尚未配对手机' : '手机服务未连接'}>
        请先在「手机配对」中连接设备，再设置本机和远程 Agent 权限。
      </Empty>
    )
  }
  return (
    <>
      <div className="am-row am-card">
        <DeviceMobile size={24} />
        <span className="am-stack">
          <strong>已配对的设备</strong>
          <small>配对于 {new Date(device.boundAt).toLocaleString('zh-CN')}</small>
        </span>
        <select
          aria-label="选择设备"
          value={device.id}
          onChange={(e) => go('phone', e.target.value)}
        >
          {devices.map((d) => (
            <option key={d.id} value={d.id}>
              {d.account} {d.kind}
            </option>
          ))}
        </select>
      </div>
      <div className="am-table">
        <div className="am-row">
          <strong>Agent 访问权限</strong>
        </div>
        {!targets.length && (
          <Empty title="暂无可分配的 Agent">
            请先完成连接验证并选择本机工作区，或验证远程服务。
          </Empty>
        )}
        {state.agents
          .filter((a) => targets.some((t) => t.agentRef === a.agentRef))
          .map((agent) => {
            const grants = accessList(state, agent.agentRef).phone.filter((p) => p.id === device.id)
            return (
              <div className="am-row" key={agent.agentRef}>
                <Mark agent={agent} />
                <span className="am-stack">
                  <strong>{agent.label}</strong>
                  <small>{grants.map((p) => p.detail).join('、') || '未授权'}</small>
                </span>
                <button disabled={ui.busy} onClick={() => open({ type: 'device', agent, device })}>
                  {agent.remote ? '管理授权' : '管理权限'}
                </button>
              </div>
            )
          })}
      </div>
      <Hint>
        这里的权限仅适用于所选设备。已有的 Codex 和 DeepSeek Harness
        工作区权限可在已绑定设备中管理。
      </Hint>
    </>
  )
}

function desktopHint(a: ManagedAgent) {
  switch (a.status) {
    case 'checking':
      return '正在核对程序和连接，请稍候。'
    case 'ready':
      return '下次启动时会自动复检。程序、账号或配置变化后需重新确认。'
    case 'changed':
      return '程序、账号、配置或代理已变化。请重新测试连接并核对授权。'
    case 'missing':
      return (
        uiText('未找到应用，请检查安装位置。') + (a.retrying ? uiText('恢复后会自动复检。') : '')
      )
    case 'invalidProgram':
      return '无法验证程序或配置文件，请检查安装来源、文件类型和访问权限。'
    case 'authRequired':
      return '请在桌面应用中登录后再测试连接。'
    case 'handshakeFailed':
      return (
        uiText('连接失败，请检查应用和代理设置。') + (a.retrying ? uiText('稍后会自动重试。') : '')
      )
    default:
      return '请点击「测试连接」核对程序来源。确认后下次启动会自动复检。'
  }
}

function verificationHint(a: ManagedAgent) {
  if (!a.workspace) {
    return a.kind === 'claude'
      ? '如需委派，请先选择工作区，再测试连接。'
      : '请先选择工作区，再测试连接。'
  }
  if (a.canDelegate) {
    return '本次启动已验证，可配置手机权限。'
  }
  if (a.qualification) {
    if (!a.qualification.text) {
      return '请先试运行并收到完整回答。'
    }
    return a.qualification.stop
      ? '回答和停止已验证。请再次测试连接，确认程序和账号未变化。'
      : '再次试运行，等任务开始后在执行记录中停止。'
  }
  if (a.status !== 'localOnly') {
    return '请先测试连接。'
  }
  if (a.source === 'opencode') {
    return '需已验证的 OpenCode 1.19.6 原生程序、明确的模型配置和 API 密钥。'
  }
  if (a.kind === 'claude') {
    return '请使用已验证的 Claude Code 2.1.197 原生程序。'
  }
  return '当前构建或账号未通过委托验证。请检查程序版本和本机登录配置。'
}

function Detail({ ui, a, go }: { ui: Controls; a: ManagedAgent; go: Nav }) {
  const [page, set] = useState<'overview' | 'permissions' | 'history'>('overview')
  const { state, busy, open, send } = ui
  const { agentRef, remote, qualification } = a
  const claude = a.kind === 'claude' ? claudeRouteInfo(a) : undefined
  const pendingProxy = needsProxyChoice(a)
  const independent = a.source === 'cli' || a.source === 'opencode'
  const access = accessList(state, agentRef)
  const running = state.runs.filter((r) => r.agentRef === agentRef && r.canCancel).length
  const impact =
    '涉及 ' + access.total + ' 项授权、' + running + ' 个进行中任务。原授权及续聊将失效。'
  function change(remove = false) {
    if (!remove && !a.enabled) {
      void send({ op: 'setEnabled', agentRef, enabled: true })
      return
    }
    const action = remove ? '移除' : '停用'
    open({
      type: 'confirm',
      title: action + ' ' + a.label + '？',
      action,
      commands: [
        remove ? { op: 'remove', agentRef } : { op: 'setEnabled', agentRef, enabled: false },
      ],
      content: (
        <>
          {ui.library && (
            <Usage names={catalogRows(ui).find((t) => t.id === agentRef)?.usage ?? []} />
          )}
          <p>{impact}</p>
          <Hint warn>
            {remote ? '已发送的远程请求无法撤回。' : '请核对正在执行的任务。'}
            {remove ? '脱敏执行记录将保留。' : '重新启用后需要再次授权。'}
          </Hint>
        </>
      ),
    })
  }
  async function workspace() {
    const result = await send({ op: 'choose', target: 'workspace' })
    if (result?.path && result.path !== a.workspace) {
      open({
        type: 'confirm',
        title: '确认工作区',
        action: '确认选择',
        commands: [{ op: 'workspace', agentRef, path: result.path }],
        content: (
          <>
            <p>{a.label} 的本机工作区</p>
            <code>{result.path}</code>
            <Hint warn={!!a.workspace}>
              {a.workspace
                ? impact
                : independent
                  ? '目录用于区分授权。仅传递文字，不读取项目文件。'
                  : '请只选择允许读写的目录。选择后还需分别授权。'}
            </Hint>
          </>
        ),
      })
    }
  }
  const seen = new Set(a.features)
  const features = a.features.filter((v) => !(remote && v === 'start' && seen.has('remoteText')))
  const paused = state.rollout?.programs === false && !['desktop', 'remote'].includes(a.source)
  const available = !paused && canProbe(a, state.outbound)
  const needsProject = a.kind === 'dsh' && !a.workspace
  const trial =
    a.enabled &&
    !pendingProxy &&
    (a.kind === 'a2a'
      ? state.outbound && (remote?.status === 'pending' || remote?.status === 'verified')
      : !paused &&
        state.rollout?.writes !== false &&
        !needsProject &&
        !claude?.blocked &&
        (a.source !== 'opencode' || !!qualification) &&
        (a.status === 'ready' ||
          a.status === 'localOnly' ||
          (a.source === 'desktop' && a.retrying)))
  return (
    <section className="am-card am-detail">
      <div className="am-line am-intro">
        <Mark agent={a} large />
        <span className="am-stack">
          <h2>{a.label}</h2>
          <small>{describe(a)}</small>
        </span>
        <button
          role="switch"
          disabled={busy}
          aria-label={a.label + ' 启用状态'}
          aria-checked={a.enabled}
          onClick={() => change()}
        >
          {a.enabled ? '已启用' : '已停用'}
        </button>
      </div>
      <div className="am-tabs">
        <button aria-pressed={page === 'overview'} onClick={() => set('overview')}>
          概览
        </button>
        <button aria-pressed={page === 'permissions'} onClick={() => set('permissions')}>
          授权范围 <span className="am-count">{access.total}</span>
        </button>
        <button aria-pressed={page === 'history'} onClick={() => set('history')}>
          执行记录
        </button>
      </div>
      <div className="am-content">
        {page === 'history' ? (
          <Runs ui={ui} agentRef={agentRef} />
        ) : page === 'permissions' ? (
          !access.total ? (
            <Empty title="尚未授权">可在群工具和手机设置中查看访问范围。</Empty>
          ) : (
            <div className="am-table">
              {[...access.groups, ...access.phone].map((p, i) => (
                <button
                  className="am-row"
                  key={i}
                  onClick={() => go(i < access.groups.length ? 'groups' : 'phone', p.id)}
                >
                  {i < access.groups.length ? <GroupAvatar room={p} /> : <DeviceMobile />}
                  <span className="am-stack">
                    <strong>{p.label}</strong>
                    <small>{p.detail}</small>
                  </span>
                  <CaretRight />
                </button>
              ))}
            </div>
          )
        ) : (
          <>
            <dl>
              <dt>连接状态</dt>
              <dd>
                <Activity value={statusOf(a, state.outbound)} />
              </dd>
              {a.kind === 'a2a' ? (
                <>
                  <dt>服务地址</dt>
                  <dd>
                    <code>{remote?.endpoint ?? '服务登记不可用'}</code>
                  </dd>
                  <dt>接入协议</dt>
                  <dd>A2A 1.0 · JSON-RPC</dd>
                  <dt>身份验证</dt>
                  <dd>Bearer · {remote?.alias ?? '待配置'}</dd>
                  <dt>服务技能</dt>
                  <dd>{remote?.skills.join('、') || '暂无'}</dd>
                  {remote && (
                    <>
                      <dt>Agent Card</dt>
                      <dd>
                        <details>
                          <summary>
                            {remote.name} · {remote.version}
                          </summary>
                          <code>{remote.cardUrl}</code>
                        </details>
                      </dd>
                    </>
                  )}
                </>
              ) : (
                <>
                  <dt>程序位置</dt>
                  <dd>
                    <code>{a.path ?? (a.source === 'desktop' ? '由系统检测' : '未选择')}</code>
                  </dd>
                  {!!a.args?.length && (
                    <>
                      <dt>启动参数</dt>
                      <dd>
                        <code>{a.args.join('\n')}</code>
                      </dd>
                    </>
                  )}
                  <dt>程序版本</dt>
                  <dd>{a.version ?? '待检测'}</dd>
                  {claude && (
                    <>
                      <dt>模型服务</dt>
                      <dd>{claude.label}</dd>
                    </>
                  )}
                  <dt>工作区</dt>
                  <dd className={ui.library ? 'am-line am-workspace-path' : 'am-line'}>
                    <button
                      className="am-pick-directory"
                      disabled={busy || !a.enabled}
                      onClick={() => void workspace()}
                    >
                      <FolderSimple size={16} aria-hidden="true" />
                      {a.workspace ? '更换' : '选择目录'}
                    </button>
                    {a.workspace ? (
                      <code className="am-stack">{a.workspace}</code>
                    ) : (
                      <small>尚未选择</small>
                    )}
                  </dd>
                </>
              )}
              <dt>网络代理</dt>
              <dd>
                <ProxyChip
                  agent={a}
                  disabled={busy || paused}
                  edit={() => open({ type: 'proxy', agent: a })}
                />
              </dd>
            </dl>
            {ui.library && a.kind === 'codex' && a.source === 'desktop' && (
              <ReaderProtection agent={a} library={ui.library} />
            )}
            {ui.library && (
              <Usage names={catalogRows(ui).find((t) => t.id === agentRef)?.usage ?? []} />
            )}
            {pendingProxy && (
              <Hint warn>
                {a.proxyUnreadable
                  ? '无法读取原有代理配置。'
                  : '原先沿用的 Codex 代理无法自动迁移。'}
                请先确认此实例的网络代理，再测试连接和试运行。
              </Hint>
            )}
            <h3>可用能力</h3>
            {features.length ? (
              <div className="am-features">
                {features.map((v) => (
                  <span key={v}>
                    <CheckCircle weight="fill" size={16} />
                    {remote && v === 'cancel' ? '申请取消' : capabilities[v]}
                  </span>
                ))}
              </div>
            ) : (
              <p>
                {remote?.status === 'pending'
                  ? '请先试运行，验证凭据和服务能力。'
                  : '完成连接检测后显示可用能力。'}
              </p>
            )}
            {a.kind === 'a2a' && (
              <Hint warn={!!remote && !['verified', 'pending'].includes(remote.status)}>
                {!state.outbound
                  ? '请先在「AI 工具」中开启「允许 CoWork 调用远程 Agent」。'
                  : remote?.status === 'authRequired'
                    ? '服务拒绝了当前凭据。请更换凭据并重新试运行。'
                    : !remote || !['verified', 'pending'].includes(remote.status)
                      ? '服务信息发生变化。请重新读取卡片、核对目标并更换凭据。'
                      : '此服务只接收确认过的文字，不会共享本机目录、文件或其他会话。'}
              </Hint>
            )}
            {a.source === 'desktop' && a.enabled && (
              <Hint warn={!a.canDelegate && a.status !== 'checking'}>{uiText(desktopHint(a))}</Hint>
            )}
            {paused && <Hint>独立程序已暂停，配置仍保留。</Hint>}
            {a.kind !== 'a2a' && state.rollout?.writes === false && (
              <Hint>本机执行已暂停。群聊仍可使用内置 Codex 只读分析。</Hint>
            )}
            {needsProject && <Hint>试运行前请在上方选择已在 DeepSeek Harness 打开的工作区。</Hint>}
            {claude?.blocked && !paused && <Hint warn>{claude.hint}</Hint>}
            {independent &&
              !paused &&
              !pendingProxy &&
              !claude?.blocked &&
              qualification?.project && (
                <Hint>
                  {claude?.hint}
                  项目模式仅本次启动有效。
                  {a.kind === 'codex' ? '读取或写入单个文本文件' : '写入或编辑单个文件'}
                  需逐次审批。群任务由本机审批，手机任务由发起设备审批。
                </Hint>
              )}
            {independent &&
              !paused &&
              !pendingProxy &&
              !claude?.blocked &&
              !qualification?.project && (
                <Hint>
                  {claude?.hint}
                  仅文字对话，每次使用独立的空白目录，不调用工具或加载历史。
                  {uiText(verificationHint(a))}
                </Hint>
              )}
            {qualification?.project !== undefined && canDelegate(a, state.outbound) && !paused && (
              <div className="am-line">
                <span className="am-stack">
                  {qualification.project ? '项目模式 · 可续聊' : '仅本轮文字'}
                </span>
                <button
                  className="am-link"
                  disabled={busy || state.rollout?.writes === false}
                  onClick={() =>
                    void send({
                      op: 'projectMode',
                      agentRef,
                      revision: a.revision,
                      enabled: !qualification.project,
                    })
                  }
                >
                  {qualification.project ? '切换为仅文字' : '开启项目模式'}
                </button>
              </div>
            )}
            {!independent && a.status === 'localOnly' && <Hint>请先测试连接并完成委托验证。</Hint>}
          </>
        )}
      </div>
      <div className="am-buttons am-foot">
        {a.source !== 'desktop' && (
          <>
            <button className="am-link am-remove" disabled={busy} onClick={() => change(true)}>
              <Trash size={15} />
              移除
            </button>
            <button
              className="am-link"
              disabled={busy || paused}
              onClick={() => open({ type: 'add', agent: a })}
            >
              {a.kind === 'a2a' ? '更换凭据' : '编辑'}
            </button>
          </>
        )}
        <button disabled={busy || !available} onClick={() => void send({ op: 'probe', agentRef })}>
          <ArrowClockwise />
          测试连接
        </button>
        <button
          className="primary"
          disabled={busy || !trial}
          onClick={() => open({ type: 'trial', agent: a })}
        >
          <Play weight="fill" />
          试运行
        </button>
      </div>
    </section>
  )
}

function BatchCheck({ ui }: { ui: Controls }) {
  const { state, busy, open } = ui
  const { agents, outbound } = state
  if (ui.library) {
    return (
      <button
        className="am-link"
        disabled={busy || ui.library.busy || !catalogRows(ui).some((t) => t.checkable)}
        onClick={() => open({ type: 'batch' })}
      >
        <ArrowClockwise size={14} />
        全部检测
      </button>
    )
  }
  const checks = agents.filter(
    (a) =>
      canProbe(a, outbound) &&
      (state.rollout?.programs !== false || a.source === 'desktop' || a.source === 'remote')
  )

  return (
    <button
      className="am-link"
      disabled={busy || !checks.length}
      onClick={() =>
        open({
          type: 'confirm',
          title: '检测下列 Agent？',
          action: '开始检测',
          commands: checks.map((a) => ({ op: 'probe', agentRef: a.agentRef })),
          content: (
            <>
              {checks.map((a) => (
                <div className="am-line" key={a.agentRef}>
                  <Mark agent={a} />
                  <span className="am-stack">
                    <strong>{a.label}</strong>
                    <small>{a.remote?.endpoint ?? a.path ?? describe(a)}</small>
                  </span>
                </div>
              ))}
              <Hint>本机程序可能启动握手。远程服务仅复检卡片，不发送试题。</Hint>
            </>
          ),
        })
      }
    >
      <ArrowClockwise size={14} />
      全部检测
    </button>
  )
}

function Catalog({
  ui,
  selected,
  select,
  embedded,
  go,
}: {
  embedded: boolean
  ui: Controls
  selected?: string
  select(id: string): void
  go: Nav
}) {
  const { state, busy, open } = ui
  const { agents, outbound } = state
  const agent = agents.find((a) => a.agentRef === selected) ?? agents[0]
  return (
    <>
      {embedded ? (
        <Instances ui={ui} select={select} />
      ) : (
        <div className="am-grid">
          <div>
            <div className="am-line am-caption">
              <strong>
                已接入 <span className="am-count">{agents.length}</span>
              </strong>
              <BatchCheck ui={ui} />
            </div>
            <div className="am-list">
              {agents.map((a) => (
                <button
                  key={a.agentRef}
                  aria-pressed={agent?.agentRef === a.agentRef}
                  onClick={() => select(a.agentRef)}
                >
                  <Mark agent={a} />
                  <span className="am-stack">
                    <strong>{a.label}</strong>
                    <small>{describe(a)}</small>
                  </span>
                  <Activity value={statusOf(a, outbound)} />
                </button>
              ))}
            </div>
          </div>
          {agent ? (
            <Detail key={agent.agentRef} ui={ui} a={agent} go={go} />
          ) : (
            <Empty title="尚未接入 Agent">点击「添加 Agent」选择本机程序或远程服务。</Empty>
          )}
        </div>
      )}
      <section className="am-card am-a2a" aria-label="A2A 服务">
        <div className="am-row">
          <ArrowSquareOut size={21} />
          <span className="am-stack">
            <strong>允许 CoWork 调用远程 Agent</strong>
            <small>通过 A2A 发送文字。需先添加并授权，每次发送前由你确认。</small>
          </span>
          <button
            role="switch"
            aria-label="允许 CoWork 调用远程 Agent"
            aria-checked={outbound}
            disabled={busy}
            onClick={() =>
              open({
                type: 'confirm',
                title: outbound ? '关闭远程调用？' : '开启远程调用？',
                commands: [{ op: 'setOutbound', enabled: !outbound }],
                action: outbound ? '关闭调用' : '开启调用',
                content: (
                  <Hint warn={outbound}>
                    {outbound
                      ? '阻止新请求。已提交的任务仍可能在远端执行。'
                      : '允许主动连接已确认的服务，发送文字仍需逐次确认。'}
                  </Hint>
                ),
              })
            }
          >
            {outbound ? '已开启' : '已关闭'}
          </button>
        </div>
        <div className="am-row">
          <ArrowSquareIn size={21} />
          <span className="am-stack">
            <strong>允许外部 Agent 调用 CoWork</strong>
            <small>已授权的 Agent 可通过 A2A 提交文本任务，仅限只读分析。</small>
          </span>
          {state.inboundRunning && <span className="am-activity good">运行中</span>}
          <button
            className="am-link"
            aria-label="管理外部 Agent 调用 CoWork"
            aria-haspopup="dialog"
            disabled={busy}
            onClick={() => open({ type: 'inbound' })}
          >
            管理 <CaretRight size={15} />
          </button>
        </div>
      </section>
    </>
  )
}

type ManagerProps = {
  visit?: (id: string) => void
  onTabChange?: (tab: Tab | undefined) => void
  onPendingChange?: (count: number) => void
  devices?: ReactNode
  phonePairing?: ReactNode
}
export function AgentManager({
  devices,
  visit,
  onTabChange,
  onPendingChange,
  phonePairing,
}: ManagerProps = {}) {
  const embedded = !!onTabChange
  const callbacks = useRef({ onTabChange, onPendingChange })
  callbacks.current = { onTabChange, onPendingChange }
  const active = useRef(false)
  const pending = useRef(0)
  const workspace = useRef<HTMLElement>(null)

  const dialog = useRef<HTMLDialogElement>(null)
  const [shown, setShown] = useState(false)
  const [state, update] = useState<AgentState>()
  const [tab, setTab] = useState<Tab>('agents')
  const split = embedded && typeof window.desk.projects === 'function'
  const [toolPage, showTools] = useState(false)
  const home = split && tab === 'agents' && !toolPage
  const library = useLibrary(shown && split && (tab === 'agents' || tab === 'groups'))
  const [focusProject, focus] = useState<string>()
  const [scope, setScope] = useState<string>()
  const [selected, select] = useState<string>()
  const [draft, edit] = useState<Draft>()
  const editing = useRef(draft?.type)
  editing.current = draft?.type
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const version = useRef(0)
  const last = useRef(0)
  const working = useRef(0)
  function go(next: Tab, id?: string) {
    library.clear()
    showTools(next === 'groups')
    focus(undefined)
    setScope(id)
    setTab(next)
    if (embedded) {
      select(undefined)
    }
    edit(undefined)
    setError('')
    setNote('')
  }
  async function send(command: AgentCommand): Promise<AgentResponse | undefined> {
    const passive = command.op === 'status'
    if (!passive && working.current) {
      return
    }
    const id = ++last.current
    if (!passive) {
      working.current = id
      setBusy(true)
      setError('')
      setNote('')
    }
    const generation = version.current
    try {
      const response = await window.desk.agents(command)
      if (!active.current || version.current !== generation) {
        return
      }
      if (response.state && last.current === id) {
        update(response.state)
        reportPending(response.state.approvals.length)
      }
      if (!response.ok) {
        setError(response.error ?? '未能完成操作，请再试一次。')
        return
      }
      if (!passive) {
        setNote(response.message ?? '')
        if (!response.state || last.current !== id) {
          void send({ op: 'status' })
        }
      }
      return response
    } catch {
      if (version.current === generation) {
        setError('无法连接本机 Agent 服务。请刷新后重试。')
      }
    } finally {
      if (!passive && working.current === id) {
        working.current = 0
        setBusy(false)
      }
    }
  }
  function reportPending(count: number) {
    pending.current = count
    callbacks.current.onPendingChange?.(count)
  }
  function hide() {
    if (!active.current) {
      return
    }
    active.current = false
    ++version.current
    dialog.current?.close()
    setShown(false)
    edit(undefined)
    update(undefined)
    setError('')
    setNote('')
    callbacks.current.onTabChange?.(undefined)
  }
  useLayoutEffect(() => {
    if (shown) {
      callbacks.current.onTabChange?.(tab)
    }
  }, [shown, tab])
  useEffect(() => {
    function show(next: Tab, id?: string) {
      active.current = true
      ++version.current
      // 授权有时限，不能因上一个页面的检测请求尚未返回而阻塞。
      working.current = 0
      setBusy(false)
      setShown(true)
      go(next, id)
      if (!dialog.current?.open) {
        dialog.current?.showModal()
      }
      void send({ op: 'status' })
    }
    function activate(event: Event) {
      const { tab, groupId } = (event as CustomEvent).detail
      show(tab, groupId)
      focus((event as CustomEvent).detail.project)
    }
    function refresh() {
      if (active.current && !working.current) {
        void send({ op: 'status' })
      }
    }
    const unlisten = window.desk.onAgentChange?.((event) => {
      if (event.approval) {
        // 试运行提交后直接进入确认。其他审批只更新计数，保留当前表单和未提交的输入。
        if (
          active.current &&
          (editing.current || !!document.querySelector('.project-drawer[open], .project-detail')) &&
          !(editing.current === 'trial' && working.current)
        ) {
          void send({ op: 'status' })
        } else {
          show('approvals')
        }
      } else if (!active.current && pending.current && callbacks.current.onPendingChange) {
        const stamp = ++last.current
        void window.desk
          .agents({ op: 'status' })
          .then((result) => {
            if (stamp === last.current && !active.current && result.state) {
              reportPending(result.state.approvals.length)
            }
          })
          .catch(() => {})
      } else {
        refresh()
      }
    })
    window.addEventListener(closeEvent, hide)
    window.addEventListener(openEvent, activate)
    const timer = window.setInterval(refresh, 4000)
    return () => {
      window.removeEventListener(openEvent, activate)
      window.removeEventListener(closeEvent, hide)
      window.clearInterval(timer)
      unlisten?.()
    }
  }, [])
  useEffect(() => {
    dialog.current
      ?.querySelector('nav [aria-current]')
      ?.scrollIntoView({ block: 'nearest', inline: 'center' })
  }, [shown, tab, state?.approvals.length])
  useEffect(() => {
    if (error && !draft) {
      ;(workspace.current ?? dialog.current)
        ?.querySelector('[role="alert"]')
        ?.scrollIntoView({ block: 'nearest' })
    }
  }, [error, draft])
  function open(next: Draft) {
    library.clear()
    setError('')
    setNote('')
    edit(next)
  }
  const ui = state && {
    library: split ? library : undefined,
    state: split ? { ...state, installed: library.catalog?.installed ?? [] } : state,
    open,
    busy: busy || library.busy,
    send,
  }
  const mainTab = tab === 'agents' || tab === 'groups'
  const title =
    split && tab === 'agents' && toolPage
      ? 'AI 工具'
      : embedded && mainTab
        ? 'Agent 管理'
        : embedded && tab === 'phone'
          ? '手机与权限'
          : tabs[tab]
  const rows = ui && embedded && mainTab && !home ? catalogRows(ui) : []
  const detail = tab === 'agents' ? rows.find((t) => t.id === selected) : undefined
  const leaveDetail = () => {
    select(undefined)
    setNote('')
    setError('')
    library.clear()
  }
  const heading = (
    <div className={home ? 'am-heading project-heading' : 'am-heading'}>
      {split && mainTab && !home && !detail && (
        <button className="am-link" aria-label="返回 Agent 管理" onClick={() => go('agents')}>
          <ArrowLeft size={20} />
        </button>
      )}
      {detail && (
        <button
          className="am-link"
          aria-label={split ? '返回 AI 工具' : '返回 Agent 管理'}
          onClick={leaveDetail}
        >
          <ArrowLeft size={20} />
        </button>
      )}
      <div>
        <h1>{uiText(title)}</h1>
        {!home && (
          <p>
            {split && tab === 'groups'
              ? uiText(descriptions.groups)
              : embedded && mainTab
                ? '管理本机程序、云端模型和远程服务'
                : uiText(descriptions[tab])}
          </p>
        )}
      </div>
      {tab === 'phone' && phonePairing}
      {home && (
        <button onClick={() => showTools(true)} disabled={library.busy}>
          <Plugs size={17} />
          AI 工具
        </button>
      )}
      {!home && (tab === 'agents' || (embedded && tab === 'groups' && !split)) && !detail && (
        <button
          className="primary"
          disabled={!state || busy || library.busy || (split && !library.catalog && !library.issue)}
          onClick={() => open({ type: 'add' })}
        >
          <Plus size={16} />
          {split ? '添加 AI 工具' : '添加 Agent'}
        </button>
      )}
    </div>
  )
  const content = (
    <div
      className={home ? 'am-scroll project-workspace' : 'am-scroll'}
      key={home ? 'projects' : detail ? detail.id : tab}
    >
      <div className="am-wrap">
        {!embedded && heading}
        {embedded && mainTab && !home && !detail && (
          <div className="am-catalog-tabs">
            <button
              aria-pressed={tab === 'agents'}
              onClick={() => {
                go('agents')
                showTools(true)
              }}
            >
              已接入 {split ? rows.filter((t) => t.connected).length : (state?.agents.length ?? 0)}
            </button>
            <button aria-pressed={tab === 'groups'} onClick={() => go('groups')}>
              群工具
            </button>
            {ui && tab === 'agents' && <BatchCheck ui={ui} />}
          </div>
        )}
        {error && !draft && <div role="alert">{error}</div>}
        {split && !home && tab === 'agents' && library.issue && !draft && (
          <div role="alert">{uiText(library.issue)}</div>
        )}
        {!draft && note && (
          <div role="status" className="am-note">
            {note}
            <button className="am-link" onClick={() => setNote('')} aria-label="关闭提醒">
              <X />
            </button>
          </div>
        )}
        {ui ? (
          home ? (
            <Projects
              key={scope}
              focus={focusProject}
              navigation={{
                visit,
                settings: (id) => {
                  showTools(true)
                  select(id)
                },
                probe: async (id) => {
                  const tool = catalogRows(ui).find((t) => t.id === id)
                  if (!tool?.checkable) {
                    return '请先在工具设置中启用或检查连接'
                  }
                  if (tool.type === 'model') {
                    const result = await library.send({
                      op: 'test',
                      provider: tool.model.provider,
                      revision: tool.model.revision,
                    })
                    return result?.message ?? '请核对最新连接状态'
                  }
                  if (tool.type === 'desk') {
                    const result = await library.send({ op: 'catalog' }, true)
                    return result?.catalog?.desktops?.find((d) => d.id === id)?.connected
                      ? '已连接'
                      : '未连接'
                  }
                  const result = await send({ op: 'probe', agentRef: id })
                  const agent = result?.state?.agents.find((a) => a.agentRef === id)
                  return agent ? statusOf(agent, result!.state!.outbound) : '连接检查未完成'
                },
              }}
              state={ui.state}
              library={library}
              scope={scope}
              runs={() => go('runs')}
            />
          ) : tab === 'groups' ? (
            <GroupAccess ui={ui} id={scope} go={go} />
          ) : tab === 'phone' ? (
            <>
              {devices}
              <Phones ui={ui} id={scope} go={go} />
            </>
          ) : tab === 'approvals' ? (
            <Approvals ui={ui} />
          ) : tab === 'runs' ? (
            <>
              {split && <ExecutionTimes groups={ui.state.groups} />}
              <Runs ui={ui} />
            </>
          ) : detail ? (
            detail.type === 'program' ? (
              <Detail key={detail.id} ui={ui} a={detail.agent} go={go} />
            ) : (
              <ConnectionDetail key={detail.id} tool={detail} ui={ui} leave={leaveDetail} />
            )
          ) : (
            <>
              <Catalog embedded={embedded} ui={ui} selected={selected} select={select} go={go} />
            </>
          )
        ) : (
          !error && (
            <div role="status" className="am-loading">
              正在读取本机状态…
            </div>
          )
        )}
      </div>
    </div>
  )
  const editor = ui && draft && (
    <Editor
      {...ui}
      draft={draft}
      error={error}
      close={() => {
        edit(undefined)
        setError('')
        library.clear()
      }}
      finish={(ref, runs) => {
        edit(undefined)
        if (ref) {
          select(ref)
          if (embedded && draft.type === 'add') {
            setTab('agents')
          }
        }
        if (runs) {
          setTab((current) => (current === 'approvals' ? 'approvals' : 'runs'))
        }
      }}
    />
  )
  if (embedded) {
    return shown ? (
      <section
        className="am am-workspace"
        ref={workspace}
        aria-label="助手与权限"
        onKeyDown={(event) => event.stopPropagation()}
      >
        {heading}
        {content}
        {editor}
      </section>
    ) : null
  }
  return createPortal(
    <dialog
      ref={dialog}
      aria-label="助手与权限"
      className="am am-window"
      onKeyDown={(e) => e.stopPropagation()}
      onClose={(event) => {
        if (event.target === event.currentTarget && !event.currentTarget.open) {
          hide()
        }
      }}
    >
      {shown && (
        <>
          <div className={'am-top' + (navigator.platform.startsWith('Mac') ? ' mac' : '')}>
            <img src="./mark.svg" alt="" width="28" height="28" />
            <strong>Agents CoWork</strong>
            <span>助手设置</span>
            <button
              className="am-link"
              disabled={busy}
              aria-label="刷新状态"
              onClick={() => {
                setError('')
                void send({ op: 'status' })
              }}
            >
              <ArrowClockwise size={17} />
            </button>
            <button
              className="am-link"
              aria-label="关闭 Agent 管理"
              onClick={() => dialog.current?.close()}
            >
              <X size={18} />
            </button>
          </div>
          <div className="am-layout">
            <nav aria-label="助手与任务">
              {(Object.keys(tabs) as Tab[]).map((key) => {
                const Icon = icons[key]
                return (
                  <div key={key}>
                    {(key === 'agents' || key === 'approvals') && (
                      <small>{key === 'agents' ? '助手与权限' : '任务'}</small>
                    )}
                    <button aria-current={tab === key ? 'page' : undefined} onClick={() => go(key)}>
                      <Icon size={19} weight={tab === key ? 'fill' : 'regular'} />
                      {tabs[key]}
                      {key === 'approvals' && !!state?.approvals.length && (
                        <b>{state.approvals.length}</b>
                      )}
                    </button>
                  </div>
                )
              })}
              <div className="am-host">
                <Desktop size={21} />
                <span>我的电脑</span>
              </div>
            </nav>
            {content}
          </div>
          {editor}
        </>
      )}
    </dialog>,
    document.body
  )
}
