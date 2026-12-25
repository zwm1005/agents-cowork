import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  CaretLeft,
  FolderSimple,
  Globe,
  LockKey,
  Power,
  TerminalWindow,
  X,
} from '@phosphor-icons/react'
import { label as uiText } from '../language'
import { CloudForm } from '../forum/projects'
import { providerIds, providers, desktops, type Provider, type Desktop } from '../forum/catalog'
import { catalogRows, deskStatus, ToolMark } from './tool-catalog'
import type { McpGrant } from './mcp-grant'
import type { AgentCommand, ManagedAgent, RemotePreview } from './management'
import { IncomingAgentDialog } from '../a2a/view'
import {
  Choice,
  ModelMark,
  Activity,
  Hint,
  Mark,
  canDelegate,
  claudeRouteInfo,
  claudeSetupHint,
  describe,
  statusOf,
  type Controls,
  type Draft,
} from './settings-shared'
import type { PhoneGrant } from './phone-types'
import { ProxyFields, proxyDraft, selectedProxy, type ProxyDraft } from './settings-proxy'

type Props = Controls & {
  draft: Draft
  error: string
  close(): void
  finish(agentRef?: string, showRuns?: boolean): void
}
function Sheet({
  panel,
  title,
  children,
  action,
  disabled,
  save,
  note,
  back,
  dismiss = true,
}: {
  dismiss?: boolean
  panel: Props
  title: string
  children: ReactNode
  action?: string
  disabled?: boolean
  save?(): void
  note?: ReactNode
  back?(): void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const { busy, error, close } = panel
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return (
    <dialog
      ref={ref}
      className="am am-sheet"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) {
          close()
        }
      }}
    >
      <div className="am-head">
        {back && (
          <button className="am-link" aria-label="上一步" disabled={busy} onClick={back}>
            <CaretLeft size={17} />
          </button>
        )}
        <h2>{title}</h2>
        {panel.state.approvals.length > 0 && (
          <span className="am-count" role="status">
            待我审批 {panel.state.approvals.length}
          </span>
        )}
        <button className="am-link" aria-label="关闭对话框" onClick={close} disabled={busy}>
          <X size={18} />
        </button>
      </div>
      <div className="am-body">
        <fieldset disabled={busy}>{children}</fieldset>
      </div>
      <div className="am-bottom">
        {note}
        {error && <div role="alert">{error}</div>}
        <div className="am-buttons">
          {dismiss && (
            <button disabled={busy} onClick={close}>
              取消
            </button>
          )}
          {action && (
            <button className="primary" onClick={save} disabled={busy || disabled}>
              {busy ? '处理中…' : action}
            </button>
          )}
        </div>
      </div>
    </dialog>
  )
}

const presets = [
  { kind: 'codex', source: 'cli', label: 'Codex CLI' },
  { kind: 'claude', source: 'cli', label: 'Claude Code' },
  { kind: 'acp', source: 'opencode', label: 'OpenCode' },
  { kind: 'acp', source: 'qoder', label: 'Qoder' },
  { kind: 'acp', source: 'workbuddy', label: 'WorkBuddy' },
  { kind: 'acp', source: 'custom', label: '自定义 Agent' },
] as const
type Preset = (typeof presets)[number]
type ChoiceKind = Preset | 'remote' | 'select'
function cardAddress(value: string) {
  try {
    const url = new URL(value.includes('://') ? value : 'https://' + value)
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.port ||
      /[\s\\?#]/.test(value) ||
      !url.hostname.includes('.') ||
      /^[\d.]+$/.test(url.hostname) ||
      /(?:^|\.)(localhost|local|internal|lan|localdomain|home\.arpa|onion)$/i.test(url.hostname)
    ) {
      return
    }
    if (url.pathname === '/') {
      url.pathname = '/.well-known/agent-card.json'
    }
    return url.href
  } catch {
    return
  }
}
function AddForm({ panel, draft }: { panel: Props; draft: Extract<Draft, { type: 'add' }> }) {
  const { agent } = draft
  const remoteOnly = panel.state.rollout?.programs === false
  const existing = presets.find((p) => p.kind === agent?.kind && p.source === agent.source)
  const [choice, setChoice] = useState<ChoiceKind>(
    existing ?? (agent?.kind === 'a2a' || (remoteOnly && !panel.library) ? 'remote' : 'select')
  )
  const { library } = panel
  const [model, setModel] = useState<Provider | undefined>(draft.provider)
  const [desktop, setDesktop] = useState<Desktop>()
  const pathRequest = useRef(0)
  const [path, setPath] = useState(agent?.path ?? '')
  const [args, setArgs] = useState(agent?.args?.join('\n') ?? '')
  const [network, setNetwork] = useState(() => proxyDraft(agent))
  const [address, setAddress] = useState(agent?.remote?.cardUrl ?? '')
  const [preview, setPreview] = useState<RemotePreview>()
  const [alias, setAlias] = useState(agent?.remote?.alias ?? '')
  const [label, setLabel] = useState(agent?.label ?? '')
  const token = useRef<HTMLInputElement>(null)
  const { state, send, finish } = panel
  function choose(next: ChoiceKind) {
    if (next === choice) {
      return
    }
    const stamp = ++pathRequest.current
    if (
      !agent &&
      typeof next === 'object' &&
      next.source !== 'custom' &&
      state.installed?.includes(next.label)
    ) {
      void window.desk
        .agents({ op: 'detectProgram', label: next.label })
        .then((r) => {
          if (pathRequest.current === stamp && r.path) {
            setPath(r.path)
          }
        })
        .catch(() => {})
    }
    setChoice(next)
    setLabel(typeof next === 'object' && next.source !== 'custom' ? next.label : '')
    setPreview(undefined)
    setAlias('')
    setPath('')
    setArgs('')
    setNetwork(proxyDraft())
  }
  if (library && model) {
    return (
      <CloudForm
        key={model}
        id={model}
        library={library}
        close={panel.close}
        back={
          draft.provider
            ? undefined
            : () => {
                library.clear()
                setModel(undefined)
              }
        }
      />
    )
  }
  if (library && desktop) {
    const name = desktops[desktop]
    const status = library.catalog?.desktops?.find((d) => d.id === desktop)
    const program = presets.find((p) => p.label === name)!
    return (
      <Sheet
        title={name}
        panel={{ ...panel, busy: library.busy, error: library.issue }}
        action={status?.registered ? '重新复制配置' : '启用并复制配置'}
        disabled={!status}
        back={() => {
          library.clear()
          setDesktop(undefined)
        }}
        save={async () => {
          const result = await library.send({ op: 'desktop', id: desktop, enable: true })
          if (result) {
            panel.finish(desktop)
          }
        }}
      >
        <div className="am-line">
          <Mark agent={program} />
          <strong className="am-stack">{name} · 桌面版</strong>
          {status && <Activity value={deskStatus(status)} />}
        </div>
        <p>复制配置，在桌面应用中手动导入 MCP，开启协作后让助手调用 cowork_wait 等待任务。</p>
        <Hint>配置仅供本机使用。启用连接不会自动接单，也不会改变群权限。</Hint>
        {!remoteOnly && (
          <>
            <strong>也可以使用命令行</strong>
            <Choice
              icon={<TerminalWindow size={22} />}
              title={desktop === 'desk-qoder' ? 'Qoder CLI' : 'CodeBuddy CLI'}
              detail="ACP · --acp"
              selected={false}
              choose={() => {
                library.clear()
                setDesktop(undefined)
                choose(program)
              }}
            />
          </>
        )}
      </Sheet>
    )
  }
  if (choice === 'select') {
    const installed = (label: string) => !!state.installed?.includes(label)
    if (library) {
      function deskFor(p: Preset) {
        return library?.catalog?.desktops?.find((d) => desktops[d.id] === p.label)
      }
      function rank(p: Preset) {
        return (
          Number(installed(p.label + ' · Desktop')) * 4 +
          Number(installed(p.label)) * 2 +
          Number(!!deskFor(p)?.registered)
        )
      }
      const options = presets
        .filter((p) => p.source !== 'custom' && (!remoteOnly || deskFor(p)))
        .sort((a, b) => rank(b) - rank(a))
      return (
        <Sheet title="添加 AI 工具" panel={panel}>
          <button type="button" onClick={() => void library.send({ op: 'catalog' }, true)}>
            重新检测
          </button>
          {[true, false].map((foundOnDevice) => (
            <div key={String(foundOnDevice)} className="am-tool-choices">
              <h3>{foundOnDevice ? '本机已安装' : '更多工具'}</h3>
              {foundOnDevice && !options.some((p) => rank(p) >= 2) && (
                <small>未检测到预设程序，可以手动选择。</small>
              )}
              {options
                .filter((p) => rank(p) >= 2 === foundOnDevice)
                .map((p) => {
                  const d = deskFor(p)
                  const found = [
                    installed(p.label + ' · Desktop') ? uiText('已发现应用') : '',
                    installed(p.label) ? uiText('已找到 CLI') : '',
                  ].filter(Boolean)
                  return (
                    <Choice
                      key={p.label}
                      title={p.label}
                      icon={<Mark agent={p} />}
                      selected={false}
                      detail={[
                        ...found,
                        d ? (remoteOnly ? uiText('桌面版') : uiText('桌面版或 CLI')) : describe(p),
                        d?.registered ? deskStatus(d) : '',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                      choose={() => {
                        if (d) {
                          setDesktop(d.id)
                        } else {
                          choose(p)
                        }
                      }}
                    />
                  )
                })}
            </div>
          ))}
          <div className="am-tool-choices">
            <h3>云端模型</h3>
            {providerIds.map((id) => {
              const c = library.catalog?.cloud.find((m) => m.provider === id)
              return (
                <Choice
                  key={id}
                  title={uiText(providers[id].name)}
                  selected={false}
                  disabled={!library.catalog}
                  detail={c?.model ?? 'API Key'}
                  icon={<ModelMark id={id} />}
                  choose={() => setModel(id)}
                />
              )
            })}
          </div>
          <Choice
            icon={<Globe size={23} />}
            selected={false}
            title="自定义 AI 工具"
            detail={
              remoteOnly
                ? uiText('远程服务 · A2A')
                : uiText('接入远程 A2A 服务或兼容 ACP 的本机程序')
            }
            choose={() => choose('remote')}
          />
        </Sheet>
      )
    }
    return (
      <Sheet title={state.installed ? '添加 AI 工具' : '添加 Agent'} panel={panel}>
        <p>接入已安装的本机程序，或通过 A2A 连接远程服务。</p>
        {presets
          .filter((p) => p.source !== 'custom')
          .sort((a, b) => Number(installed(b.label)) - Number(installed(a.label)))
          .map((p) => (
            <Choice
              key={p.label}
              icon={<Mark agent={p} />}
              title={p.label}
              detail={(installed(p.label) ? '本机已安装 · ' : '') + describe(p)}
              choose={() => choose(p)}
              selected={false}
            />
          ))}
        <Choice
          icon={<Globe size={23} />}
          selected={false}
          title="自定义 Agent"
          detail="接入远程 A2A 服务或兼容 ACP 的本机程序"
          choose={() => choose('remote')}
        />
      </Sheet>
    )
  }
  const remote = choice === 'remote'
  const target = remote ? ({ kind: 'a2a', source: 'remote' } as const) : choice
  const proxy = selectedProxy(target, network)
  function changeNetwork(value: ProxyDraft) {
    setNetwork(value)
    if (remote && preview) {
      setPreview(undefined)
      setAlias('')
      setLabel('')
    }
  }
  const custom = remote || choice.source === 'custom'
  const url = cardAddress(address.trim())
  const sameCard =
    url && state.agents.find((a) => a.agentRef !== agent?.agentRef && a.remote?.cardUrl === url)
  const duplicate = state.agents.some(
    (a) => a.agentRef !== agent?.agentRef && a.label === label.trim()
  )
  const invalidArgs =
    !remote &&
    custom &&
    (args.split('\n').filter((line) => line.trim()).length > 32 ||
      args.split('\n').some((line) => line.length > 2048))
  const read = remote && !preview
  const expired = preview && preview.expires <= Date.now()
  const enable = remote && !state.outbound
  async function save() {
    if (choice === 'select') {
      return
    }
    if (enable) {
      await send({ op: 'setOutbound', enabled: true })
      return
    }
    if (!proxy) {
      return
    }
    if (remote && !preview) {
      const response = await send({ op: 'discover', address: address.trim(), proxy })
      if (response?.preview) {
        setPreview(response.preview)
        setLabel(agent?.label ?? response.preview.name.slice(0, 80))
      }
      return
    }
    let result
    const ref = agent ? { agentRef: agent.agentRef } : {}
    if (remote) {
      if (!preview || !token.current?.reportValidity()) {
        return
      }
      const value = token.current.value
      token.current.value = ''
      result = await send({
        op: 'saveRemote',
        proxy,
        discoveryRef: preview.discoveryRef,
        label: label.trim(),
        alias: alias.trim(),
        token: value,
        ...ref,
      })
      if (!result) {
        setPreview(undefined)
      }
    } else {
      result = await send({
        op: 'register',
        kind: choice.kind,
        source: choice.source,
        label: label.trim(),
        networkRef: 'direct',
        proxy,
        path,
        ...(custom ? { args: args.split('\n').filter((line) => line.trim().length > 0) } : {}),
        ...ref,
      })
    }
    if (result) {
      finish(
        agent?.agentRef ?? result.state?.agents.find((a) => a.label === label.trim())?.agentRef
      )
    }
  }
  return (
    <Sheet
      panel={panel}
      title={
        agent
          ? remote
            ? '更换服务与凭据'
            : '编辑本机程序'
          : custom
            ? '自定义 Agent'
            : '添加 ' + choice.label
      }
      back={!agent && (!remoteOnly || panel.library) ? () => choose('select') : undefined}
      action={enable ? '开启远程调用' : read ? '读取 Agent Card' : agent ? '确认更换' : '确认添加'}
      disabled={
        !enable &&
        (!proxy ||
          (read
            ? !url
            : duplicate ||
              !label.trim() ||
              (remote ? !alias.trim() || !!expired : !path || invalidArgs)))
      }
      save={() => void save()}
    >
      {custom && !agent && !preview && !remoteOnly && (
        <>
          <p>选择 Agent 的运行位置</p>
          <Choice
            title="远程服务 · A2A"
            detail="通过服务地址发现技能和认证要求"
            icon={<Mark agent={{ kind: 'a2a', source: 'remote' }} />}
            selected={remote}
            choose={() => choose('remote')}
          />
          <Choice
            title="本机程序"
            detail="选择支持 ACP 协议的本地程序"
            icon={<TerminalWindow size={21} />}
            selected={!remote}
            choose={() => choose(presets[presets.length - 1])}
          />
        </>
      )}
      {remote ? (
        <>
          {enable ? (
            <Hint>
              开启后，CoWork 可以连接远程 Agent。外部 Agent 调用 CoWork、手机使用远程 Agent
              都需单独授权。
            </Hint>
          ) : (
            <>
              <label>
                服务域名或 Agent Card 完整地址
                <input
                  autoCapitalize="off"
                  autoComplete="off"
                  spellCheck={false}
                  value={address}
                  placeholder="https://"
                  maxLength={2048}
                  onChange={(e) => {
                    setAddress(e.target.value)
                    setPreview(undefined)
                    setAlias('')
                    setLabel('')
                  }}
                />
              </label>
              {address && !url && (
                <div role="alert">请使用公开域名和 HTTPS 默认端口，不带账号、参数或片段。</div>
              )}
              <ProxyFields target={target} value={network} change={changeNetwork} compact />
              {!preview && url && (
                <small>
                  将读取 <code>{url}</code>
                </small>
              )}
              {sameCard && (
                <Hint>
                  「{sameCard.label}」已接入这个地址。若只需更新凭据，请在原服务中选择「更换凭据」。
                </Hint>
              )}
              {preview ? (
                <>
                  <div className="am-preview">
                    <strong>
                      {preview.name} · {preview.version}
                    </strong>
                    <small>A2A 1.0 · JSON-RPC · Bearer</small>
                    <code>{preview.endpoint}</code>
                    <span>服务技能　{preview.skills.join('、')}</span>
                    <button className="am-link" onClick={() => setPreview(undefined)}>
                      重新读取卡片
                    </button>
                  </div>
                  {expired && <div role="alert">服务卡片预览已过期，请重新读取。</div>}
                </>
              ) : (
                <Hint>仅公开读取服务卡片，不携带凭据，不发送任务。</Hint>
              )}
            </>
          )}
        </>
      ) : (
        <>
          {(choice.source === 'qoder' || choice.source === 'workbuddy') && (
            <Hint>
              {choice.source === 'qoder'
                ? '选择 Qoder CLI 的 qoder 可执行文件。'
                : '选择 WorkBuddy 对应的 CodeBuddy CLI 可执行文件 codebuddy。'}{' '}
              使用固定参数 --acp。需要预先登录，握手成功后可在本机确认文字试运行。
            </Hint>
          )}
          <label>程序位置</label>
          <div className="am-line">
            <input aria-label="程序位置" readOnly value={path} placeholder="选择本机可执行文件" />
            <button
              onClick={async () => {
                ++pathRequest.current
                const selected = await send({ op: 'choose', target: 'program' })
                if (selected?.path) {
                  setPath(selected.path)
                }
              }}
            >
              浏览…
            </button>
          </div>
          {custom && (
            <label>
              启动参数 <small>每行一个参数，不使用 Shell 命令。请勿填写密钥。</small>
              <textarea
                rows={3}
                maxLength={65536}
                value={args}
                onChange={(e) => setArgs(e.target.value)}
              />
              {invalidArgs && (
                <span role="alert">最多 32 个参数，每个参数不超过 2048 个字符。</span>
              )}
            </label>
          )}
          <ProxyFields target={target} value={network} change={changeNetwork} compact />
        </>
      )}
      {!read && !enable && (
        <>
          <label>
            Agent 名称
            <input value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} />
          </label>
          {duplicate && <div role="alert">名称已存在，请换一个名称。</div>}
          {remote && (
            <>
              <label>
                凭据别名
                <input
                  autoComplete="off"
                  maxLength={80}
                  value={alias}
                  onChange={(e) => setAlias(e.target.value)}
                />
              </label>
              <label>
                Bearer 凭据
                <input
                  autoComplete="new-password"
                  type="password"
                  ref={token}
                  required
                  maxLength={8192}
                  spellCheck={false}
                  onInput={(event) => {
                    const input = event.currentTarget
                    input.setCustomValidity(
                      !input.value || /^[a-zA-Z0-9._~+/-]+=*$/.test(input.value)
                        ? ''
                        : '只粘贴凭据内容，不包含 Bearer 前缀或空格。'
                    )
                  }}
                />
              </label>
            </>
          )}
          <Hint warn={!!agent}>
            {agent ? '更换配置会使旧授权和会话失效。' : ''}
            {remote
              ? '凭据仅在本机加密保存。添加后先确认发送一条试运行文字，验证通过才能授权。'
              : choice.kind === 'claude'
                ? claudeSetupHint +
                  (agent ? '更换后请重新测试连接并重新授权。' : '添加后请测试连接。')
                : '添加后测试连接，确认程序来源和可用能力。未通过委托验证的程序仅可在空白目录试运行。'}
          </Hint>
        </>
      )}
    </Sheet>
  )
}

function McpPicker({
  panel,
  grant,
  change,
}: {
  panel: Props
  grant?: McpGrant
  change: (grant?: McpGrant) => void
}) {
  const [servers, setServers] = useState<string[]>()
  const [server, select] = useState(grant?.server ?? '')
  const [catalog, show] = useState<McpGrant>()
  const view = catalog ?? grant
  async function list() {
    const result = await panel.send({ op: 'mcpServers' })
    if (result?.mcpServers) {
      setServers([...new Set([...result.mcpServers, 'cowork_local_codegraph'])])
    }
  }
  async function load() {
    const next = (await panel.send({ op: 'mcpTools', server }))?.mcpCatalog
    if (next) {
      show(next)
      if (
        grant &&
        (grant.server !== next.server ||
          grant.revision !== next.revision ||
          grant.tools.some(
            (t) => !next.tools.some((row) => row.stamp === t.stamp && row.name === t.name)
          ))
      ) {
        change()
      }
    }
  }
  return (
    <div className="am-mcp">
      <div className="am-row">
        <strong>只读 MCP 工具{grant ? ' · ' + grant.tools.length + ' 项' : ' · 未授权'}</strong>
        {grant && (
          <button
            type="button"
            onClick={() => {
              change()
              show(undefined)
              select('')
            }}
          >
            清空选择
          </button>
        )}
        <button type="button" onClick={list}>
          选择服务
        </button>
      </div>
      <small>
        本机为全群提供这些工具。读取工具时会启动或连接服务。请只选可信的只读工具，服务会收到查询参数，模型和成员可能看到结果。
      </small>
      {servers &&
        (servers.length ? (
          <div className="am-line">
            <select
              aria-label="只读 MCP 服务"
              value={server}
              onChange={(e) => {
                select(e.target.value)
                show(undefined)
                change()
              }}
            >
              <option value="">选择本机 Codex 已启用的服务</option>
              {servers.map((s) => (
                <option value={s} key={s}>
                  {s === 'cowork_local_codegraph' ? 'CodeGraph · 仅当前项目已有索引' : s}
                </option>
              ))}
            </select>
            <button type="button" disabled={!server} onClick={load}>
              读取工具
            </button>
          </div>
        ) : (
          <small>未找到可用服务。请先在本机 Codex 中配置并启用 MCP 服务。</small>
        ))}
      {server === 'cowork_local_codegraph' && (
        <small>
          仅在本群授权后，读取各项目目录内已有的
          .codegraph/codegraph.db，返回调用双方的符号名。不会创建或更新索引。
        </small>
      )}
      {view && (
        <div className="am-mcp-tools">
          <small>
            {view.server} · {view.tools.length ? '最多选择 16 项' : '服务没有声明可用的只读工具'}
          </small>
          {view.tools.map((t) => {
            const checked = !!grant?.tools.some((row) => row.name === t.name)
            return (
              <label key={t.name} className="am-line">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!checked && (grant?.tools.length ?? 0) >= 16}
                  onChange={() => {
                    const current = grant?.tools ?? []
                    const tools = checked
                      ? current.filter((row) => row.name !== t.name)
                      : [...current, t]
                    change(tools.length ? { ...view, tools } : undefined)
                  }}
                />
                <code>{t.name}</code>
              </label>
            )
          })}
        </div>
      )}
    </div>
  )
}
function GroupTools({ panel, draft }: { panel: Props; draft: Extract<Draft, { type: 'tools' }> }) {
  const { group } = draft
  const [mcp, change] = useState(group.mcp)
  return (
    <Sheet
      panel={panel}
      title={group.title + ' · 只读 MCP 工具'}
      action="保存工具"
      disabled={JSON.stringify(mcp) === JSON.stringify(group.mcp)}
      save={async () => {
        if (
          group.revision &&
          (await panel.send({ op: 'groupTools', groupId: group.id, revision: group.revision, mcp }))
        ) {
          panel.finish()
        }
      }}
    >
      {group.mode === 'read' ? (
        <McpPicker panel={panel} grant={mcp} change={change} />
      ) : (
        <>
          <Hint>当前群模式下不会调用只读 MCP 工具。</Hint>
          <button type="button" disabled={!mcp} onClick={() => change(undefined)}>
            清空选择
          </button>
        </>
      )}
    </Sheet>
  )
}
function DeviceForm({ panel, draft }: { panel: Props; draft: Extract<Draft, { type: 'device' }> }) {
  const { device, agent } = draft
  const { id, boundAt, revision } = device
  const [grants, set] = useState(device.grants)
  const targets = panel.state.phone.targets.filter((t) => t.agentRef === agent.agentRef)
  function update(targetId: string, mode: PhoneGrant['mode'] | 'off') {
    set((old) => {
      const rest = old.filter((g) => g.targetId !== targetId)
      return mode === 'off' ? rest : [...rest, { targetId, mode }]
    })
  }
  return (
    <Sheet
      panel={panel}
      title="管理手机权限"
      action="保存权限"
      disabled={!targets.length}
      save={async () => {
        if (await panel.send({ op: 'phoneGrant', update: { id, boundAt, revision, grants } })) {
          panel.finish()
        }
      }}
    >
      <div className="am-line">
        <Mark agent={agent} />
        <span className="am-stack">
          <strong>{agent.label}</strong>
          <small>{device.account}</small>
        </span>
      </div>
      {targets.map((t) => {
        const mode = grants.find((g) => g.targetId === t.targetId)?.mode ?? 'off'
        return t.target === 'remoteText' ? (
          <label className="am-line" key={t.targetId}>
            <input
              type="checkbox"
              checked={mode === 'execute'}
              onChange={(e) => update(t.targetId, e.target.checked ? 'execute' : 'off')}
            />
            允许这台手机发送文字请求
          </label>
        ) : (
          <label className="am-line" key={t.targetId}>
            <FolderSimple size={17} />
            <span className="am-stack">{t.workspaceLabel ?? t.label}</span>
            <select
              value={mode}
              onChange={(e) => update(t.targetId, e.target.value as PhoneGrant['mode'] | 'off')}
            >
              <option value="off">未授权</option>
              <option value="view">仅查看</option>
              <option value="execute">可执行</option>
            </select>
          </label>
        )
      })}
      <Hint>
        {agent.kind === 'a2a' ? (
          <>
            仅发送手机确认过的文字，不增加目录权限。
            <br />
            {agent.remote?.endpoint}
          </>
        ) : agent.qualification?.project ? (
          '可执行设备可以续聊，并自行审批项目内的单文件操作。请仅授权给可信设备。'
        ) : agent.qualification ? (
          '仅可发送当前文字，不读取项目文件或对话历史。'
        ) : (
          '可执行包含查看权限。设备授权相互独立。'
        )}
      </Hint>
    </Sheet>
  )
}

function Trial({ panel, draft }: { panel: Props; draft: Extract<Draft, { type: 'trial' }> }) {
  const { agent, run } = draft
  const [text, set] = useState('')
  const remote = agent.kind === 'a2a'
  return (
    <Sheet
      panel={panel}
      title={run ? '补充文字' : remote ? '试运行远程 Agent' : '本机试运行'}
      action={remote ? '提交发送确认' : '开始试运行'}
      disabled={!text.trim()}
      save={async () => {
        const result = await panel.send(
          run
            ? { op: 'supplement', runId: run.runId, text }
            : { op: 'trial', agentRef: agent.agentRef, text }
        )
        if (result) {
          panel.finish(agent.agentRef, true)
        }
      }}
    >
      <div className="am-line">
        <Mark agent={agent} />
        <span className="am-stack">
          <strong>{agent.label}</strong>
          <small>{remote ? agent.remote?.endpoint : describe(agent)}</small>
        </span>
      </div>
      {run?.answer && <div className="am-text">{run.answer}</div>}
      <label>
        {remote ? '发送正文' : '试运行内容'}
        <textarea
          rows={5}
          maxLength={65536}
          placeholder="输入本次任务…"
          value={text}
          onChange={(e) => set(e.target.value)}
        />
      </label>
      <Hint warn={agent.kind === 'dsh'}>
        {remote
          ? '仅在确认后发送这段文字，不附带文件、目录或本机历史。'
          : agent.kind === 'dsh'
            ? '将在选定的 DeepSeek 项目中试运行，启动前需再次确认目录。'
            : agent.qualification?.project
              ? '在选定工作区试运行。文件操作需逐次批准。'
              : agent.kind === 'claude'
                ? '在独立的空白目录试运行。'
                : '在独立的空白目录试运行。程序可能连接其配置的模型服务。'}
        {agent.kind === 'claude' && claudeRouteInfo(agent).trial}
      </Hint>
    </Sheet>
  )
}

function ProxyForm({ panel, agent }: { panel: Props; agent: ManagedAgent }) {
  const original = proxyDraft(agent)
  const [value, setValue] = useState(original)
  const proxy = selectedProxy(agent, value)
  const changed =
    proxy &&
    (proxy.mode !== original.mode ||
      (proxy.mode === 'manual' && proxy.address !== original.address))
  return (
    <Sheet
      panel={panel}
      title="网络代理"
      action="保存代理"
      disabled={!changed}
      save={async () => {
        if (
          proxy &&
          changed &&
          (await panel.send({
            op: 'setProxy',
            agentRef: agent.agentRef,
            revision: agent.revision,
            proxy,
          }))
        ) {
          panel.finish()
        }
      }}
    >
      <div className="am-line am-proxy-owner">
        <Mark agent={agent} />
        <span className="am-stack">
          <strong>{agent.label}</strong>
          <small>{describe(agent)}</small>
        </span>
      </div>
      <ProxyFields target={agent} value={value} change={setValue} />
      <Hint>
        仅影响此实例的桌面、群聊和手机新任务。
        {agent.kind === 'claude' && 'Claude 的模型网关保持不变。'}
        更改后原授权和续聊失效，请{agent.kind === 'a2a' ? '重新试运行验证' : '重新测试连接'}
        并重新授权。
      </Hint>
    </Sheet>
  )
}

export function Editor(panel: Props) {
  const { draft, state } = panel
  const changed = () => {
    if ('agent' in draft && draft.agent) {
      const original = draft.agent
      const current = state.agents.find((a) => a.agentRef === original.agentRef)
      if (
        !current ||
        current.revision !== original.revision ||
        current.workspace !== original.workspace ||
        current.enabled !== original.enabled ||
        current.claudeRoute !== original.claudeRoute ||
        current.claudeGatewayReady !== original.claudeGatewayReady ||
        current.remote?.status !== original.remote?.status
      ) {
        return true
      }
      if (draft.type === 'trial' && original.kind === 'a2a' && !state.outbound) {
        return true
      }
    }
    if (draft.type === 'device') {
      const current = state.phone.devices.find((d) => d.id === draft.device.id)
      return (
        !current ||
        current.boundAt !== draft.device.boundAt ||
        current.revision !== draft.device.revision ||
        !state.phone.connected
      )
    }
    if (draft.type === 'tools') {
      return state.groups.find((g) => g.id === draft.group.id)?.revision !== draft.group.revision
    }
    if (draft.type === 'trial' && draft.run) {
      return !state.runs.some((r) => r.runId === draft.run?.runId && r.canSupplement)
    }
    return false
  }
  if (changed() && !panel.busy) {
    return (
      <Sheet panel={panel} title="配置已变化">
        <Hint warn>原来的授权或运行环境已变化，请关闭此窗口，核对最新状态后重新操作。</Hint>
      </Sheet>
    )
  }
  switch (draft.type) {
    case 'batch':
      return <BatchForm panel={panel} />
    case 'inbound':
      return <IncomingAgentDialog close={panel.close} />
    case 'add':
      return <AddForm panel={panel} draft={draft} />
    case 'proxy':
      return <ProxyForm panel={panel} agent={draft.agent} />
    case 'tools':
      return <GroupTools panel={panel} draft={draft} />
    case 'device':
      return <DeviceForm panel={panel} draft={draft} />
    case 'trial':
      return <Trial panel={panel} draft={draft} />
    case 'confirm':
      return (
        <Sheet
          panel={panel}
          title={draft.title}
          action={draft.action}
          save={async () => {
            for (const command of draft.commands) {
              if (!(await panel.send(command))) {
                return
              }
            }
            panel.finish()
          }}
        >
          {draft.content}
        </Sheet>
      )
  }
}

function BatchForm({ panel }: { panel: Props }) {
  const library = panel.library!
  const [tools] = useState(() => catalogRows(panel).filter((t) => t.checkable))
  const [phase, step] = useState<'confirm' | 'running' | 'done'>('confirm')
  const [results, show] = useState<Record<string, string>>({})
  const alive = useRef(true)
  useLayoutEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const running = phase === 'running'
  const done = phase === 'done'
  const latest = useRef(panel)
  latest.current = panel
  const rows = catalogRows(panel)
  async function start() {
    if (done) {
      panel.close()
      return
    }
    if (running) {
      return
    }
    step('running')
    let desktops
    if (tools.some((t) => t.type === 'desk')) {
      desktops = (await library.send({ op: 'catalog' }, true))?.catalog?.desktops
    }
    for (const tool of tools) {
      if (!alive.current) {
        return
      }
      let status = uiText('检测失败')
      const current = catalogRows(latest.current).find((t) => t.id === tool.id)
      if (
        !current?.checkable ||
        (tool.type === 'program' &&
          (current.type !== 'program' || current.agent.revision !== tool.agent.revision))
      ) {
        status = uiText('配置已变化')
      } else if (tool.type === 'program') {
        const result = await panel.send({ op: 'probe', agentRef: tool.id })
        const agent = result?.state?.agents.find((a) => a.agentRef === tool.id)
        if (agent && result?.state) {
          status = catalogRows({ ...panel, state: result.state }).find((t) => t.id === tool.id)
            ?.connected
            ? uiText('已接入')
            : statusOf(agent, result.state.outbound)
        }
      } else if (tool.type === 'desk') {
        const found = desktops?.find((d) => d.id === tool.id && d.registered)
        if (found) {
          status = found.connected ? uiText('已接入') : deskStatus(found)
        }
      } else {
        const result = await library.send({
          op: 'test',
          provider: tool.model.provider,
          revision: tool.model.revision,
        })
        if (result?.catalog?.cloud.find((m) => m.provider === tool.id)?.verified) {
          status = uiText('已接入')
        }
      }
      show((prev) => ({ ...prev, [tool.id]: status }))
    }
    step('done')
  }
  return (
    <Sheet
      dismiss={!done}
      title={done ? '连接检测结果' : '检测 AI 工具'}
      panel={{ ...panel, busy: running, error: '' }}
      action={uiText(done ? '完成' : '开始检测')}
      save={() => void start()}
    >
      {tools.map((t) => {
        const now = rows.find((row) => row.id === t.id)
        return (
          <div className="am-line" key={t.id}>
            <ToolMark tool={t} />
            <span className="am-stack">
              <strong>{t.name}</strong>
              <small>
                {t.type === 'program'
                  ? (t.agent.remote?.endpoint ?? t.agent.path ?? t.description)
                  : t.description}
              </small>
              {done && now?.type === 'desk' && now.desk.connected && (
                <small>{deskStatus(now.desk)}</small>
              )}
            </span>
            {phase !== 'confirm' && <Activity value={results[t.id] ?? uiText('检测中')} />}
          </div>
        )
      })}
      {!done && (
        <Hint>本机程序可能启动握手。桌面助手仅检查 MCP 连接，远程 Agent 仅复检服务卡片。</Hint>
      )}
      {!done && tools.some((t) => t.type === 'model') && (
        <Hint warn>云模型会逐个请求确认，发送测试消息可能产生费用。</Hint>
      )}
    </Sheet>
  )
}
