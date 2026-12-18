import {
  At,
  CaretRight,
  Check,
  Copy,
  FolderSimple,
  GearSix,
  PencilSimple,
  ShieldCheck,
  SignOut,
  UserPlus,
  UsersThree,
  X,
} from '@phosphor-icons/react'
import type { GroupInfo } from './group'
import type { Presence, RoomCard } from './protocol'
import type { ReactNode } from 'react'
import './group-panel.css'

export type Panel = 'members' | 'settings'

export function Avatar({
  name,
  self = false,
  group = false,
}: {
  name: string
  self?: boolean
  group?: boolean
}) {
  const initial = Array.from(name.trim())[0]
  return (
    <span
      aria-hidden="true"
      className={'chat-avatar' + (self ? ' self' : '') + (group ? ' group-avatar' : '')}
    >
      {group ? <UsersThree size={23} weight="fill" /> : (initial || '?').toLocaleUpperCase()}
    </span>
  )
}

function memberStatus(m: Presence, room: GroupInfo) {
  if (!m.online) {
    return '离线'
  }
  if (!m.reachable) {
    return room.connections[m.device] ? '在线 · 正在重连' : '在线 · 连接中'
  }
  const route = m.me ? '本机' : room.connections[m.device] === 'TURN 中继' ? '中继' : '已连通'
  const mcp = {
    connected: 'MCP 已连接',
    enabled: 'MCP 已启用',
    unknown: '检测中',
    off: 'MCP 未启用',
  }[m.mcp]
  return route + ' · ' + mcp
}

type Props = {
  tab: Panel
  room: GroupInfo
  card?: RoomCard
  busy: boolean
  windows?: boolean
  paused: boolean
  workdir: string
  archiveStatus: 'off' | 'connecting' | 'online' | 'retry'
  close: () => void
  toggleAuto: (card: RoomCard) => void
  edit: () => void
  mention: (m: Presence) => void
  invite: () => void
  automatic: () => void
  choose: () => void
  leave: () => void
  flash: (text: string) => void
}

function Setting({
  icon,
  title,
  caption,
  onClick,
  id,
  active,
  disabled,
  label,
  tooltip,
}: {
  icon: ReactNode
  title: string
  caption?: string
  onClick: () => void
  id?: string
  active?: boolean
  disabled?: boolean
  label?: string
  tooltip?: string
}) {
  return (
    <button
      type="button"
      className={'group-setting' + (active ? ' active-rule' : '')}
      id={id}
      title={tooltip}
      disabled={disabled}
      aria-label={label}
      onClick={onClick}
    >
      {icon}
      <span>
        {title}
        {caption && <small>{caption}</small>}
      </span>
      <CaretRight size={15} />
    </button>
  )
}

export function GroupPanel({
  tab,
  room,
  card,
  busy,
  paused,
  windows,
  workdir,
  archiveStatus,
  close,
  toggleAuto,
  edit,
  mention,
  invite,
  automatic,
  choose,
  leave,
  flash,
}: Props) {
  const members = tab === 'members'
  const { code } = room
  const count = room.members.length
  return (
    <>
      <button type="button" className="drawer-shade" aria-label="收起右侧栏" onClick={close} />
      <section className="group-panel" aria-labelledby="panel-heading" id="group-panel">
        <div className="panel-top">
          <h2 id="panel-heading">
            {members ? '群成员' : '群设置'}
            {members && <small>{count}</small>}
          </h2>
          <button className="header-icon" title="收起侧栏" aria-label="关闭侧栏" onClick={close}>
            <X size={18} />
          </button>
        </div>
        {members ? (
          <div className="panel-content">
            <div className="memberlist">
              {room.members.map((m) => (
                <button
                  type="button"
                  key={m.device}
                  data-peer={m.name}
                  data-reachable={m.reachable ? 'yes' : 'no'}
                  title={
                    m.device +
                    ' · ' +
                    (!m.online
                      ? '离线'
                      : m.me
                        ? '本机'
                        : room.connections[m.device] || '正在建立数据通道')
                  }
                  aria-label={m.me ? m.name + '（我），修改群昵称' : undefined}
                  onClick={() => {
                    if (m.me) {
                      edit()
                    } else {
                      mention(m)
                    }
                  }}
                >
                  <span className="member-portrait">
                    <Avatar name={m.name} self={m.me} />
                    <i className={'presence-dot' + (m.online ? ' online' : '')} />
                  </span>
                  <span className="member-name">
                    <span className="member-heading">
                      <b>
                        {m.name}
                        {m.me ? '（我）' : ''}
                      </b>
                      {m.owner && <span className="member-owner">群主</span>}
                    </span>
                    <small>{memberStatus(m, room)}</small>
                  </span>
                  {m.me ? <PencilSimple size={15} /> : <At size={16} />}
                </button>
              ))}
            </div>
            {room.owner && (
              <div className="panel-invite">
                {code ? (
                  <button
                    id="group-code"
                    title="复制群码"
                    onClick={() => {
                      void window.desk
                        .copy(code)
                        .then(() => flash('群码已复制'))
                        .catch(() => flash('群码复制失败'))
                    }}
                  >
                    <UserPlus size={18} />
                    <span>
                      邀请新成员
                      <code>
                        {code.slice(0, 4)} {code.slice(4)}
                      </code>
                    </span>
                    <Copy size={17} />
                  </button>
                ) : (
                  <button
                    id="invite-member"
                    title="已加入的成员无需群码"
                    onClick={invite}
                    disabled={count >= 8 || room.invitationNotice === '正在生成群码…'}
                  >
                    <UserPlus size={18} />
                    {count >= 8 ? '群成员已满' : '邀请新成员'}
                  </button>
                )}
                {room.invitationNotice && (
                  <p className="member-tip" role="status">
                    {room.invitationNotice}
                  </p>
                )}
                {code && room.until && (
                  <p className="member-tip">
                    点击复制群码，有效至{' '}
                    {new Date(room.until).toLocaleTimeString('zh-CN', {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </p>
                )}
              </div>
            )}
            {count > 1 && <p className="member-tip">点击同事的头像或昵称即可私信。</p>}
          </div>
        ) : card ? (
          <div className="panel-content group-options">
            <div className="group-summary">
              <Avatar name={card.title} group />
              <div>
                <strong title={card.title}>{card.title}</strong>
                <small>
                  群编号 <code className="group-number">{card.id.slice(0, 8).toUpperCase()}</code>
                </small>
              </div>
            </div>
            <Setting
              title={card.owner ? '群资料' : '我的群昵称'}
              icon={<PencilSimple size={18} />}
              caption={card.name}
              onClick={edit}
            />
            <div className="setting-divider" />
            <label className="auto-room">
              <Check size={18} />
              <span>
                自动加入<small>启动时进入此群</small>
              </span>
              <input
                id="auto-group"
                type="checkbox"
                aria-label="自动加入"
                disabled={busy}
                checked={card.auto}
                onChange={() => toggleAuto(card)}
              />
            </label>
            <Setting
              id="automatic"
              icon={<ShieldCheck size={19} />}
              title="自动执行"
              onClick={automatic}
              active={
                paused
                  ? !!(windows && card.local?.dsh?.length)
                  : card.autoRead || !!card.allowed.length
              }
              caption={
                paused
                  ? windows && card.local?.dsh?.length
                    ? 'DeepSeek · 已授权 ' + card.local.dsh.length + ' 人'
                    : windows
                      ? '按成员设置'
                      : '已暂停'
                  : card.autoRead
                    ? card.local
                      ? '已开启 · 含本机执行'
                      : '已开启 · 只读分析'
                    : card.allowed.length
                      ? '已授权 ' + card.allowed.length + ' 人'
                      : '已关闭'
              }
            />
            <Setting
              id="group-workdir"
              icon={<FolderSimple size={19} />}
              title={windows || card.local?.dsh?.length ? '本机工作目录' : 'Codex 工作目录'}
              label={
                windows || card.local?.dsh?.length ? '更改本机工作目录' : '更改 Codex 工作目录'
              }
              caption={
                card.workdir || !card.root.endsWith(card.id)
                  ? workdir.split(/[\\/]/).slice(-2).join('/')
                  : '群默认目录'
              }
              tooltip={workdir}
              disabled={busy}
              onClick={choose}
            />
            {archiveStatus !== 'off' && (
              <Setting
                title="群管理"
                id="archive"
                icon={<GearSix size={18} />}
                tooltip="群消息和成员同步至管理服务，私信仅记录收发状态。点击打开管理页"
                caption={
                  { online: '已同步', connecting: '同步中', retry: '等待重试' }[archiveStatus]
                }
                onClick={() =>
                  void window.desk
                    .archiveOpen(card.id)
                    .catch(() => flash('群管理暂不可用，请检查网络或等待同步'))
                }
              />
            )}
            <div className="setting-divider" />
            <button className="end" onClick={leave}>
              <SignOut size={18} />
              暂离群聊
            </button>
          </div>
        ) : (
          <p>正在读取本群设置…</p>
        )}
      </section>
    </>
  )
}
