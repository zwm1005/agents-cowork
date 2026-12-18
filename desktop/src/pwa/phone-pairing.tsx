import { services } from '../services'
import { useEffect, useRef, useState, useMemo } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowsClockwise,
  ArrowLeft,
  Check,
  CheckCircle,
  Copy,
  DeviceMobile,
  MagnifyingGlass,
  ShieldCheck,
  X,
} from '@phosphor-icons/react'
import qrcode from 'qrcode-generator'
import type {
  DshAccess,
  Invitation,
  PhoneState,
  PhoneDevice,
  PhoneDecision,
  PhoneRequest,
  PhoneList,
  PhoneWorkspace,
} from './management'
import { ProviderIcon, providerName, type Provider } from './provider-icons'
import './phone-pairing.css'

const desktop = window.desk

function startCode(url: string) {
  const qr = qrcode(0, 'M')
  qr.addData(url)
  qr.make()
  return qr.createDataURL(8, 32)
}

function identity(d: PhoneDevice) {
  return (
    <div className="ph-identity">
      <span className="ph-avatar">
        <DeviceMobile size={22} />
      </span>
      <div>
        <strong>{d.kind || '手机网页版'}</strong>
        <div>
          账号 {d.account} · 设备 {d.id.slice(-6).toUpperCase()}
        </div>
      </div>
    </div>
  )
}

function review(pair: PhoneRequest, action: 'approve' | 'deny'): PhoneDecision {
  return { action, id: pair.id, code: pair.code, expires: pair.expires }
}

function RequestRow({
  pair,
  busy,
  decide,
}: {
  pair: PhoneRequest
  busy: boolean
  decide: (choice: PhoneDecision) => void
}) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const seconds = Math.max(0, Math.ceil((pair.expires - now) / 1000))
  const remaining = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
  return (
    <section className="ph-request">
      <div className="ph-line">
        {identity(pair)}
        <span className="ph-time">{seconds ? remaining + ' 后过期' : '已过期'}</span>
      </div>
      <div className="ph-code">{pair.code.match(/.{4}/g)?.join(' ')}</div>
      {pair.approved ? (
        <div className="ph-wait" role="status">
          <CheckCircle weight="fill" size={18} />
          电脑已批准，请在手机上点「确认绑定」
        </div>
      ) : (
        <p>请确认这是你的手机，并核对两端的 8 位数字。</p>
      )}
      <div className="ph-controls">
        <button
          type="button"
          disabled={busy || !seconds}
          onClick={() => decide(review(pair, 'deny'))}
        >
          {pair.approved ? '撤回批准' : '拒绝'}
        </button>
        {!pair.approved && (
          <button
            type="button"
            className="primary"
            disabled={busy || !seconds}
            onClick={() => decide(review(pair, 'approve'))}
          >
            <Check size={16} weight="bold" />
            数字一致，允许配对
          </button>
        )}
      </div>
    </section>
  )
}

function StartPairing({ windows }: { windows?: boolean }) {
  const [invite, setInvite] = useState<Invitation>()
  const [loading, setLoading] = useState(true)
  const [now, setNow] = useState(Date.now())
  const [copy, setCopy] = useState('')
  const url = invite ? services.mobile + '#pair=' + invite.code : ''
  const qr = useMemo(() => url && startCode(url), [url])
  async function load(rotate = false) {
    setCopy('')
    setLoading(true)
    setInvite(undefined)
    try {
      setInvite(await desktop.phoneInvite(rotate))
      setNow(Date.now())
    } catch {
      setInvite(undefined)
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => {
    void load()
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  useEffect(() => {
    if (!copy) {
      return
    }
    const timer = window.setTimeout(() => setCopy(''), 2500)
    return () => clearTimeout(timer)
  }, [copy])
  if (loading) {
    return <p role="status">正在为这台电脑生成邀请…</p>
  }
  if (!invite || now >= invite.expires) {
    return (
      <div className="ph-offline">
        <p>{invite ? '邀请已过期' : '暂时连不上网关，请检查电脑网络后重试。'}</p>
        <button onClick={() => void load(true)}>重新生成邀请</button>
      </div>
    )
  }
  const seconds = Math.ceil((invite.expires - now) / 1000)
  return (
    <section className="ph-start">
      <img src={qr} width="160" height="160" alt="扫描一次性邀请，配对这台电脑" />
      <div>
        <strong>
          绑定移动端 · {windows ? 'Windows' : 'Mac'} {invite.label}
        </strong>
        <b className="ph-invite">{invite.code.match(/.{4}/g)?.join(' ')}</b>
        <p>
          {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')} 后过期
        </p>
        <button
          type="button"
          onClick={() =>
            void desktop
              .copy(url)
              .then(() => setCopy('已复制'))
              .catch(() => setCopy('复制失败，请重试'))
          }
        >
          {copy === '已复制' ? <Check size={15} /> : <Copy size={15} />}
          {copy || '复制手机端链接'}
        </button>
        <button type="button" onClick={() => void load(true)}>
          换一个
        </button>
      </div>
    </section>
  )
}

function DeviceRow({
  device,
  busy,
  decide,
  manage,
}: {
  device: PhoneDevice
  busy: boolean
  decide: (choice: PhoneDecision) => void
  manage: () => void
}) {
  const [confirming, setConfirming] = useState(false)
  const count = (device.remote?.length ?? 0) + (device.dsh?.remote.length ?? 0)
  return (
    <div className="ph-device">
      <div className="ph-line">
        {identity(device)}
        {!confirming && (
          <button
            type="button"
            className="ph-link"
            onClick={() => setConfirming(true)}
            disabled={busy}
          >
            解除绑定
          </button>
        )}
      </div>
      {confirming ? (
        <div className="ph-confirm">
          <p>解除后，这台设备将无法查看会话、发起任务或审批操作。再次访问需重新配对。</p>
          <div className="ph-controls">
            <button type="button" onClick={() => setConfirming(false)}>
              取消
            </button>
            <button
              type="button"
              className="ph-danger"
              disabled={busy}
              onClick={() => decide({ action: 'revoke', id: device.id, boundAt: device.boundAt })}
            >
              确认解除
            </button>
          </div>
        </div>
      ) : (
        <div className="ph-line ph-device-access">
          <span>{count ? '可执行与审批 · ' + count + ' 个工作区' : '仅查看会话'}</span>
          {device.boundAt ? (
            <button type="button" onClick={manage} disabled={busy}>
              管理执行权限
            </button>
          ) : (
            <small>请重新配对后再授权执行</small>
          )}
        </div>
      )}
    </div>
  )
}

function WorkspaceName({
  workspace,
  fingerprint,
}: {
  workspace?: PhoneWorkspace
  fingerprint: string
}) {
  return (
    <span className="ph-workspace-name">
      <bdi>{workspace?.name || '暂不可用的工作区'}</bdi>
      <small>
        <bdi>{workspace?.directoryHint || '工作区标识 ' + fingerprint.slice(0, 10)}</bdi>
      </small>
    </span>
  )
}

function AccessEditor(props: Parameters<typeof RemoteAccess>[0]) {
  const { device, list, busy } = props
  const [provider, select] = useState<Provider>(
    !list.projects && list.dshStatus === 'ready' ? 'dsh' : 'codex'
  )
  const multi = !!list.dshStatus || !!device.dsh
  return (
    <section className="ph-remote">
      {identity(device)}
      {multi && (
        <div className="ph-providers" role="group" aria-label="选择编程助手">
          {(['codex', 'dsh'] as const).map((value) => (
            <button
              key={value}
              type="button"
              disabled={busy}
              aria-pressed={provider === value}
              onClick={() => select(value)}
            >
              <ProviderIcon provider={value} size={17} />
              {providerName(value)}
            </button>
          ))}
        </div>
      )}
      {provider === 'dsh' ? <DshEditor {...props} /> : <RemoteAccess {...props} />}
    </section>
  )
}

function DshEditor({ device, list, busy, back, decide }: Parameters<typeof RemoteAccess>[0]) {
  const previous = device.dsh ?? { read: [], remote: [] }
  const [next, update] = useState(previous)
  const [reviewing, review] = useState(false)
  const [search, setSearch] = useState('')
  const active = list.devices.find((d) => d.id === device.id && d.boundAt === device.boundAt)
  const { boundAt } = device
  if (
    !boundAt ||
    !active ||
    active.account !== device.account ||
    JSON.stringify(active.dsh) !== JSON.stringify(device.dsh)
  ) {
    return (
      <div className="ph-offline">
        <p>设备或授权已变化，请重新核对。</p>
        <button type="button" onClick={back}>
          返回设备列表
        </button>
      </div>
    )
  }
  const available = new Map(list.dshWorkspaces?.map((w) => [w.fingerprint, w]))
  const level = (access: DshAccess, id: string) =>
    access.remote.includes(id) ? 'run' : access.read.includes(id) ? 'read' : 'off'
  const labels = { off: '不共享', read: '仅查看', run: '可执行' }
  const all = [...new Set([...available.keys(), ...previous.read, ...next.read])]
  const changed = all.filter((id) => level(next, id) !== level(previous, id))
  const additions = changed.filter(
    (id) =>
      (next.read.includes(id) && !previous.read.includes(id)) ||
      (next.remote.includes(id) && !previous.remote.includes(id))
  )
  const missing = additions.some((id) => !available.has(id))
  const filtered = all.filter((id) => {
    const w = available.get(id)
    return (
      !w ||
      (w.name + ' ' + w.directoryHint)
        .toLocaleLowerCase()
        .includes(search.trim().toLocaleLowerCase())
    )
  })
  function change(id: string, value: string) {
    const read = next.read.filter((current) => current !== id)
    const remote = next.remote.filter((current) => current !== id)
    if (value !== 'off') {
      read.push(id)
    }
    if (value === 'run') {
      remote.push(id)
    }
    update({ read, remote })
  }
  return (
    <>
      {reviewing ? (
        <>
          <div className="ph-warning" role="note">
            {additions.length > 0 && (
              <p>手机可查看所选 DeepSeek 工作区的本地历史，包括此前使用其他 API 密钥创建的会话。</p>
            )}
            {next.remote.some((id) => !previous.remote.includes(id)) && (
              <p>
                可执行的工作区允许手机在电脑上调用 DeepSeek
                Harness，使用本机模型额度。每次修改文件都要单独确认，不开放终端命令。
              </p>
            )}
            <p>保存后会停止这台手机正在执行的任务，Codex 授权保持不变。</p>
          </div>
          <div className="ph-changes">
            {changed.map((id) => (
              <div className="ph-line" key={id}>
                <WorkspaceName workspace={available.get(id)} fingerprint={id} />
                <small>
                  {labels[level(previous, id)]} → {labels[level(next, id)]}
                </small>
              </div>
            ))}
          </div>
        </>
      ) : (
        <>
          <p>默认不共享。仅查看允许读取历史会话，可执行还允许新建和继续会话。</p>
          {list.dshStatus !== 'ready' || !available.size ? (
            <p role="status">
              {list.dshStatus === 'unavailable'
                ? '未检测到可用的 DeepSeek Harness。请安装官方桌面版后重启手机服务。'
                : '未找到可用工作区，请在 DeepSeek Harness 登录并打开本地项目。'}
            </p>
          ) : (
            <div className="ph-search">
              <MagnifyingGlass size={16} />
              <input
                type="search"
                placeholder="搜索 DeepSeek 工作区"
                aria-label="搜索 DeepSeek 工作区"
                value={search}
                onChange={(e) => setSearch(e.currentTarget.value)}
              />
            </div>
          )}
          <div className="ph-line ph-count">
            <span aria-live="polite">
              共享 {next.read.length} 个工作区 · 可执行 {next.remote.length} 个
            </span>
            {previous.read.length > 0 && (
              <button
                className="ph-link"
                type="button"
                disabled={busy}
                onClick={() => {
                  update({ read: [], remote: [] })
                  review(true)
                }}
              >
                全部撤销
              </button>
            )}
          </div>
          <div className="ph-workspaces" role="group" aria-label="DeepSeek 工作区权限">
            {filtered.map((id) => (
              <label key={id}>
                <WorkspaceName workspace={available.get(id)} fingerprint={id} />
                <select
                  value={level(next, id)}
                  disabled={busy}
                  onChange={(e) => change(id, e.currentTarget.value)}
                >
                  <option value="off">不共享</option>
                  <option value="read" disabled={!available.has(id)}>
                    仅查看
                  </option>
                  <option value="run" disabled={!available.has(id)}>
                    可执行
                  </option>
                </select>
              </label>
            ))}
            {!filtered.length && available.size > 0 && <p>没有匹配的工作区</p>}
          </div>
        </>
      )}
      {missing && <p role="alert">工作区已变化，请重新核对授权。</p>}
      <div className="ph-controls">
        <button type="button" disabled={busy} onClick={() => (reviewing ? review(false) : back())}>
          {reviewing ? '返回修改' : '取消'}
        </button>
        <button
          key={reviewing ? 'apply' : 'review'}
          type="button"
          className="primary"
          disabled={busy || missing || !changed.length}
          onClick={() =>
            reviewing
              ? decide({ action: 'dsh', id: device.id, boundAt, previous, next })
              : review(true)
          }
        >
          {reviewing ? (additions.length ? '确认授权' : '确认撤销') : '核对权限'}
        </button>
      </div>
    </>
  )
}

// 保留打开时的绑定版本与原授权，后台刷新不能把尚未确认的选择覆盖到其他绑定上。
function RemoteAccess({
  device,
  list,
  busy,
  decide,
  back,
}: {
  device: PhoneDevice
  list: PhoneList
  busy: boolean
  decide: (choice: PhoneDecision) => void
  back: () => void
}) {
  const [search, setSearch] = useState('')
  const [reviewing, setReviewing] = useState(false)
  const [selected, setSelected] = useState(() => new Set(device.remote))
  const previous = device.remote ?? []
  const granted = new Set(previous)
  const current = list.devices.find((d) => d.id === device.id && d.boundAt === device.boundAt)
  const { boundAt } = device
  if (
    !boundAt ||
    !current ||
    current.account !== device.account ||
    (current.remote?.length ?? 0) !== granted.size ||
    current.remote?.some((id) => !granted.has(id))
  ) {
    return (
      <div className="ph-offline">
        <strong>绑定或执行权限已变化</strong>
        <p>请返回设备列表，重新核对这台手机的权限。</p>
        <button type="button" onClick={back}>
          返回设备列表
        </button>
      </div>
    )
  }
  const available = new Map(list.workspaces?.map((w) => [w.fingerprint, w]))
  const added = [...selected].filter((id) => !granted.has(id))
  const removed = previous.filter((id) => !selected.has(id))
  const missing = added.some((id) => !available.has(id))
  const needle = search.trim().toLocaleLowerCase()
  const rows = [...new Set([...previous, ...available.keys()])].filter((id) => {
    const workspace = available.get(id)
    return (
      !needle ||
      (workspace
        ? workspace.name + ' ' + workspace.directoryHint
        : '暂不可用的工作区 ' + id.slice(0, 10)
      )
        .toLocaleLowerCase()
        .includes(needle)
    )
  })
  function toggle(id: string) {
    const next = new Set(selected)
    if (next.has(id)) {
      next.delete(id)
    } else {
      next.add(id)
    }
    setSelected(next)
  }
  const changes = (title: string, ids: string[]) =>
    ids.length > 0 && (
      <>
        <h3>
          {title} · {ids.length}
        </h3>
        {ids.map((id) => (
          <WorkspaceName key={id} workspace={available.get(id)} fingerprint={id} />
        ))}
      </>
    )

  return (
    <>
      {!reviewing ? (
        <>
          <p>勾选允许这台手机新建会话、继续对话和审批 Codex 操作的工作区。其他工作区保持只读。</p>
          <div className="ph-search">
            <MagnifyingGlass size={16} />
            <input
              autoFocus
              type="search"
              placeholder="搜索工作区名称或目录"
              aria-label="搜索工作区名称或目录"
              value={search}
              onChange={(e) => setSearch(e.currentTarget.value)}
            />
          </div>
          <div className="ph-line ph-count">
            <span aria-live="polite">已选 {selected.size} 个工作区</span>
            {previous.length > 0 && (
              <button
                type="button"
                className="ph-link"
                disabled={busy}
                onClick={() => {
                  setSelected(new Set())
                  setReviewing(true)
                }}
              >
                全部撤销
              </button>
            )}
          </div>
          {!available.size && (
            <p role="status">
              暂时无法读取可授权的工作区。请确认本机手机服务已更新，且 Codex 已登录。
            </p>
          )}
          <div className="ph-workspaces" role="group" aria-label="工作区执行权限">
            {rows.map((id) => (
              <label key={id}>
                <input
                  type="checkbox"
                  checked={selected.has(id)}
                  disabled={busy}
                  onChange={() => toggle(id)}
                />
                <WorkspaceName workspace={available.get(id)} fingerprint={id} />
              </label>
            ))}
            {!rows.length && available.size > 0 && <p>没有匹配的工作区</p>}
          </div>
        </>
      ) : (
        <>
          <div className="ph-warning" role="note">
            {added.length > 0 && (
              <p>
                手机任务会按电脑上 Codex
                当前的权限运行命令。选择「完全访问」时，命令可以直接联网、修改工作区外的文件，无需逐次审批。请只授权自己控制的设备。
              </p>
            )}
            {removed.length > 0 && <p>撤销后，这台手机仍能查看相关会话。</p>}
            <p>保存权限会停止这台手机正在执行的任务，已完成的改动会保留。</p>
          </div>
          <div className="ph-changes">
            {changes('新增执行与审批', added)}
            {changes('恢复只读', removed)}
          </div>
        </>
      )}
      {missing && <p role="alert">工作区列表已变化，请返回设备列表后重新选择。</p>}
      <div className="ph-controls">
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            if (reviewing) {
              setReviewing(false)
            } else {
              back()
            }
          }}
        >
          {reviewing ? '返回修改' : '取消'}
        </button>
        {reviewing ? (
          <button
            key="apply"
            type="button"
            className="primary"
            disabled={busy || missing}
            onClick={() =>
              decide({ action: 'remote', id: device.id, boundAt, previous, remote: [...selected] })
            }
          >
            {added.length ? '确认授权' : '确认撤销'}
          </button>
        ) : (
          <button
            key="review"
            type="button"
            className="primary"
            disabled={busy || missing || !(added.length || removed.length)}
            onClick={() => setReviewing(true)}
          >
            核对权限
          </button>
        )}
      </div>
    </>
  )
}

export function PhonePairing({
  initiallyOpen,
  windows,
}: {
  initiallyOpen?: boolean
  windows?: boolean
}) {
  const [open, setOpen] = useState(!!initiallyOpen)
  const [state, setState] = useState<PhoneState>()
  const [editing, setEditing] = useState<PhoneDevice>()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [starting, setStarting] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const dialog = useRef<HTMLDialogElement>(null)
  const running = useRef(false)
  const previous = useRef<PhoneState | undefined>(undefined)
  const [focused, setFocused] = useState(() => document.hasFocus())
  useEffect(() => {
    const off = desktop.onPhoneOpen(() => setOpen(true))
    const visible = desktop.onVisibility(setFocused)
    return () => {
      off()
      visible()
    }
  }, [])
  useEffect(() => {
    if (open) {
      dialog.current?.showModal()
    } else {
      setNotice('')
      setEditing(undefined)
    }
  }, [open])
  useEffect(() => {
    if (busy) {
      return
    }
    let stopped = false
    let timer = 0
    async function poll() {
      const next = await desktop.phoneState().catch(() => ({ error: 'offline' }) as const)
      if (stopped || running.current) {
        return
      }
      const before = previous.current
      if ('error' in next) {
        setEditing(undefined)
      }
      if (open && before && !('error' in before) && !('error' in next)) {
        const bound = next.devices.find((d) => before.pending.some((p) => p.id === d.id))
        if (bound) {
          setNotice(
            next.projects
              ? '配对成功，手机已可查看工作区和历史会话。'
              : '配对成功，请在「管理执行权限」中选择可共享的工作区。'
          )
        } else if (before.devices.some((d) => !next.devices.some((n) => n.id === d.id))) {
          setNotice('设备已解除绑定。')
        } else if (
          before.pending.some((p) => !next.pending.some((n) => n.id === p.id && n.code === p.code))
        ) {
          setNotice('配对请求已取消或过期。请在手机上重新发起。')
        } else if (
          next.pending.some((p) => !before.pending.some((b) => b.id === p.id && b.code === p.code))
        ) {
          setNotice('')
        }
      }
      if (!('error' in next)) {
        setStarting(false)
      }
      previous.current = next
      setState(next)
      const unconfigured = 'error' in next && next.error === 'unconfigured'
      timer = window.setTimeout(poll, open ? 1200 : unconfigured ? 30000 : focused ? 3200 : 5500)
    }
    void poll()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [open, busy, focused, refresh])

  useEffect(() => {
    if (!starting) {
      return
    }
    const timer = window.setTimeout(() => {
      setStarting(false)
      setNotice('未能启用，请检查网络、助手登录状态和可用的工作区。')
    }, 22000)
    return () => clearTimeout(timer)
  }, [starting])
  async function enable() {
    setStarting(true)
    setNotice('')
    if (!(await desktop.phoneEnable().catch(() => false))) {
      setNotice('未能启用，请先登录 Codex 或 DeepSeek 并打开一个本地项目。')
      setStarting(false)
    }
    setRefresh((n) => n + 1)
  }
  async function decide(choice: PhoneDecision) {
    if (running.current) {
      return
    }
    running.current = true
    setBusy(true)
    setNotice('')
    try {
      const ok = await desktop.phoneDecision(choice)
      if (!ok) {
        setNotice('请求或绑定状态已变更，请重新核对。')
        previous.current = undefined
      } else if (choice.action === 'dsh') {
        previous.current = undefined
        setNotice(
          choice.next.read.length
            ? '已更新 DeepSeek Harness 权限。共享 ' +
                choice.next.read.length +
                ' 个工作区，其中 ' +
                choice.next.remote.length +
                ' 个可执行。'
            : '已撤销这台手机的 DeepSeek Harness 访问权限。'
        )
      } else if (choice.action === 'remote') {
        previous.current = undefined
        setNotice(
          choice.remote.length
            ? '已更新执行权限。手机可在 ' +
                choice.remote.length +
                ' 个 Codex 工作区执行任务和审批操作。'
            : editing?.dsh?.remote.length
              ? '已撤销这台手机的 Codex 执行权限，DeepSeek 授权保持不变。'
              : '已撤销这台手机的全部执行权限，保留只读访问。'
        )
      } else if (choice.action !== 'approve') {
        previous.current = undefined
        setNotice(choice.action === 'revoke' ? '已解除绑定。' : '已取消本次配对。')
      }
      setState(undefined)
    } catch {
      setNotice('操作未完成，请检查手机服务后重试。')
    } finally {
      setEditing(undefined)
      running.current = false
      setBusy(false)
      setRefresh((n) => n + 1)
    }
  }
  const list = state && !('error' in state) ? state : undefined
  const count = list?.pending.filter((p) => !p.approved).length || 0
  const unconfigured = state && 'error' in state && state.error === 'unconfigured'
  return (
    <>
      <button type="button" className="settings" id="phone-pairing" onClick={() => setOpen(true)}>
        <DeviceMobile size={19} />
        手机配对
        {count > 0 ? (
          <small className="ph-badge">{count} 待核对</small>
        ) : list?.pending.length ? (
          <small>待手机确认</small>
        ) : list?.devices.length ? (
          <small>已绑定 {list.devices.length}</small>
        ) : null}
      </button>
      {open &&
        createPortal(
          <dialog
            className="phone-dialog"
            ref={dialog}
            aria-labelledby="ph-title"
            onCancel={(e) => {
              if (editing) {
                e.preventDefault()
                setEditing(undefined)
              }
            }}
            onClose={() => setOpen(false)}
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                const rect = e.currentTarget.getBoundingClientRect()
                if (
                  e.clientX < rect.left ||
                  e.clientX > rect.right ||
                  e.clientY < rect.top ||
                  e.clientY > rect.bottom
                ) {
                  e.currentTarget.close()
                }
              }
            }}
          >
            <div className="ph-header">
              <div className="ph-heading">
                {editing && (
                  <button
                    type="button"
                    aria-label="返回手机配对"
                    disabled={busy}
                    onClick={() => setEditing(undefined)}
                  >
                    <ArrowLeft size={18} />
                  </button>
                )}
                <h2 id="ph-title">{editing ? '管理执行权限' : '手机配对'}</h2>
              </div>
              <button
                type="button"
                aria-label="关闭手机配对"
                onClick={() => dialog.current?.close()}
              >
                <X size={18} />
              </button>
            </div>
            <div className="ph-body">
              {!editing && notice && (
                <div className="ph-notice" role="status">
                  {notice}
                </div>
              )}
              {!state ? (
                <p role="status">正在读取设备…</p>
              ) : list && editing ? (
                <AccessEditor
                  device={editing}
                  list={list}
                  busy={busy}
                  decide={decide}
                  back={() => setEditing(undefined)}
                />
              ) : list ? (
                <>
                  <div className="ph-access">
                    <ShieldCheck size={18} weight="duotone" />
                    {list.projects
                      ? '配对后默认只读访问 Codex 的 ' + list.projects + ' 个工作区及其历史会话'
                      : '配对后请在「管理执行权限」中选择要共享的工作区'}
                  </div>
                  {list.pending.map((p) => (
                    <RequestRow key={p.id + p.expires} pair={p} busy={busy} decide={decide} />
                  ))}
                  {list.connected === false ? (
                    <p role="status" className="ph-offline">
                       {services.mobile === 'https://mobile.invalid/cowork/'
                        ? '未配置手机网关。请按仓库的自托管说明配置手机服务地址并重新构建。'
                        : '正在连接手机网关，请保持电脑联网。连接恢复后会自动重试。'}
                    </p>
                  ) : (
                    !list.pending.length && <StartPairing windows={windows} />
                  )}
                  {list.devices.length > 0 && (
                    <section className="ph-bound">
                      <h3>
                        已绑定设备 <span>{list.devices.length}</span>
                      </h3>
                      {list.devices.map((d) => (
                        <DeviceRow
                          key={d.id + (d.boundAt || 0)}
                          device={d}
                          busy={busy}
                          decide={decide}
                          manage={() => {
                            setNotice('')
                            setEditing(d)
                          }}
                        />
                      ))}
                    </section>
                  )}
                </>
              ) : (
                <section className="ph-offline">
                  <DeviceMobile size={36} />
                  <strong>
                    {unconfigured ? '这台电脑尚未配置手机访问' : '暂时连不上本机手机服务'}
                  </strong>
                  <p>
                    {unconfigured
                      ? '请先登录 Codex 或 DeepSeek 并打开一个项目。双向配对后，手机可只读查看当前 Codex 工作区和历史。执行与 DeepSeek 权限另行授权。'
                      : '请检查这台电脑的网络和本机服务，恢复后会自动重连。'}
                  </p>
                  {unconfigured && (
                    <button
                      className="primary"
                      disabled={starting}
                      type="button"
                      onClick={() => void enable()}
                    >
                      {starting ? '正在启用…' : '启用本机手机服务'}
                    </button>
                  )}
                  <button type="button" onClick={() => setRefresh((n) => n + 1)}>
                    <ArrowsClockwise size={16} />
                    重新检查
                  </button>
                </section>
              )}
            </div>
          </dialog>,
          document.body
        )}
    </>
  )
}
