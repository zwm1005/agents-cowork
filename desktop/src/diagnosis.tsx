import { useLayoutEffect, useRef, useState } from 'react'
import { CaretDown, CheckCircle, Info, WarningCircle, XCircle } from '@phosphor-icons/react'
import type { Group } from './group'
import { probeRelay, type RelayProbe } from './link'
import { waiting } from './outbox'
import { SignalChannel } from './signal-channel'
import { cleanID, configSchema, type Item, type Network, type RuntimeStatus } from './protocol'

type Rooms = ReadonlyMap<string, { group: Group; closed: boolean; items: Item[] }>
type GroupCheck = Awaited<ReturnType<Group['diagnostics']>>
type RoomResult = { id: string; title: string; check?: GroupCheck }
const icons = { ok: CheckCircle, limited: WarningCircle, error: XCircle, idle: Info }
type Summary = { tone: keyof typeof icons; title: string }
type Report = Summary & { groups: RoomResult[]; notes: string[] }

const labels = {
  direct: 'P2P 直连',
  relay: 'TURN 中继',
  unknown: '已连通，线路未知',
  pending: '未连通，正在重试',
  offline: '离线',
}

// 没有在线群时只订阅随机主题，验证取票与信令连接，不发布消息或创建群。
function probeSignal(net: Network) {
  return new Promise<boolean>((resolve) => {
    const topic = 'tandem/v1/' + (cleanID() + cleanID()).slice(0, 40) + '/host'
    const channel = new SignalChannel(net, { kind: 'discover', topic }, {
      ready: () => finish(true),
      message: () => {},
      unavailable: () => finish(false),
    })
    const timer = window.setTimeout(() => finish(false), 10000)
    function finish(ok: boolean) {
      clearTimeout(timer)
      channel.stop()
      resolve(ok)
    }
    void channel.start()
  })
}

// 群信令和已建立的成员通道可以各自工作。备用中继的探测结果不代表成员实际使用的线路。
export function connectionSummary(
  groups: RoomResult[],
  relay: RelayProbe,
  relayOnly: boolean,
  signal?: boolean
): Summary {
  if (!groups.length) {
    if (signal === false || (relayOnly && relay.status !== 'available')) {
      return { tone: 'error', title: '基础连接异常' }
    }
    if (signal || relay.status === 'available') {
      return { tone: 'ok', title: '基础连接正常' }
    }
    return relay.status === 'failed'
      ? { tone: 'error', title: '基础连接异常' }
      : { tone: 'idle', title: '暂无可检测的连接' }
  }
  const checks = groups.flatMap(({ check }) => (check ? [check] : []))
  if (!checks.length) {
    return { tone: 'idle', title: '未能完成检测' }
  }
  const routes = checks.flatMap((check) => check.routes)
  const active = routes.some((m) => m.kind !== 'pending' && m.kind !== 'offline')
  const relayBlocked = relayOnly && relay.status !== 'available'
  if (!active && (relayBlocked || !checks.some((check) => check.connected))) {
    return { tone: 'error', title: '连接异常' }
  }
  if (
    relayBlocked ||
    groups.some(({ check }) => !check?.connected) ||
    routes.some((m) => m.kind === 'pending')
  ) {
    return { tone: 'limited', title: '部分连接异常' }
  }
  return { tone: 'ok', title: '连接正常' }
}

export async function checkRooms(rooms: Rooms) {
  const snapshots = await Promise.all(
    Array.from(rooms, async ([id, room]) => {
      if (room.closed) {
        return
      }
      const check = await room.group.diagnostics().catch(() => undefined)
      return { id, room, check }
    })
  )
  const groups: RoomResult[] = []
  const pending: Item[] = []
  for (const entry of snapshots) {
    if (!entry || entry.room.closed || rooms.get(entry.id) !== entry.room) {
      continue
    }
    const { id, room, check } = entry
    groups.push({ id, title: room.group.displayTitle, check })
    for (const item of room.items) {
      if (waiting(item)) {
        pending.push(item)
      }
    }
  }
  return { groups, pending }
}

function notes(relay: RelayProbe, local: RuntimeStatus | undefined, pending: Item[]) {
  const now = Date.now()
  const age = (at: number) => {
    const seconds = Math.max(0, Math.floor((now - at) / 1000))
    return seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分钟'
  }
  const oldest = pending.reduce((min, m) => Math.min(min, m.resultAt ?? m.at), now)
  const mcp = { connected: '已连接', enabled: '已启用', off: '未启用', unknown: '状态未知' }
  return [
    'TURN 探测 · ' + relay.message,
    '本机 MCP · ' +
      mcp[local?.mcp ?? 'unknown'] +
      (local?.heartbeat ? ' · 最近心跳 ' + age(local.heartbeat) + '前' : ''),
    '待送达 ' + pending.length + ' 条' + (pending.length ? ' · 最早已等 ' + age(oldest) : ''),
  ]
}

function RoomDetails({ title, check }: { title: string; check?: GroupCheck }) {
  const routes = check?.routes ?? []
  const direct = routes.filter((m) => m.kind === 'direct').length
  const relay = routes.filter((m) => m.kind === 'relay').length
  return (
    <section className="diagnosis-room">
      <div className="diagnosis-heading">
        <b>{title}</b>
        {check && (
          <span>
            P2P 直连 {direct} · 中继 {relay}
          </span>
        )}
      </div>
      {!check ? (
        <div className="diagnosis-issue">未能读取群连接，请重新检测</div>
      ) : !check.connected ? (
        <div className="diagnosis-issue">
          群信令未连接
          {check.needsLogin
            ? '，请重新登录'
            : check.lastOnline
              ? ' · 上次在线 ' + new Date(check.lastOnline).toLocaleString('zh-CN')
              : ''}
        </div>
      ) : (
        !routes.length && <div>群信令已连接，暂无其他成员</div>
      )}
      {routes.map((m) => (
        <div className="diagnosis-member" key={m.name}>
          <span>@{m.name}</span>
          <span className={m.kind === 'pending' ? 'diagnosis-issue' : ''}>
            {labels[m.kind]}
            {'rttMs' in m && m.rttMs !== undefined && ' · ' + m.rttMs + ' ms'}
            {m.reason && ' · ' + m.reason}
          </span>
        </div>
      ))}
    </section>
  )
}

export function ConnectionDiagnosis({
  net,
  rooms,
  disabled,
}: {
  net: Network
  rooms: Rooms
  disabled: boolean
}) {
  const [report, setReport] = useState<Report>()
  const [probing, setProbing] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const generation = useRef(0)
  const panel = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    setReport(undefined)
    setProbing(false)
    setExpanded(false)
    return () => {
      // 修改设置或关闭弹窗后，忽略上次检测的迟到结果。
      generation.current++
    }
  }, [net, rooms, disabled])
  useLayoutEffect(() => {
    if (report) {
      panel.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [report, expanded])

  async function diagnose() {
    setExpanded(false)
    const id = ++generation.current
    setProbing(true)
    setReport(undefined)
    try {
      const valid = configSchema.safeParse(net).success
      const [relay, local, signal] = await Promise.all([
        valid
          ? probeRelay(net)
          : { status: 'failed' as const, message: '请核对服务地址和中继账号、密码' },
        window.desk.runtime().catch(() => undefined),
        valid && net.official && !Array.from(rooms.values()).some((room) => !room.closed)
          ? probeSignal(net)
          : undefined,
      ])
      if (id !== generation.current) {
        return
      }
      const { groups, pending } = await checkRooms(rooms)
      if (id === generation.current) {
        setReport({
          ...(valid
            ? connectionSummary(groups, relay, net.relayOnly, signal)
            : { tone: 'error', title: '连接配置不完整' }),
          groups,
          notes: [
            ...(signal === undefined ? [] : ['官方信令 · ' + (signal ? '已连接' : '未连接')]),
            ...notes(relay, local, pending),
          ],
        })
      }
    } catch {
      if (id === generation.current) {
        setReport({ tone: 'idle', title: '未能完成检测', groups: [], notes: ['请稍后重试。'] })
      }
    } finally {
      if (id === generation.current) {
        setProbing(false)
      }
    }
  }
  const Icon = report && icons[report.tone]
  return (
    <div ref={panel} className="diagnosis" data-tone={report?.tone}>
      <div className="diagnosis-row">
        <div role="status" aria-atomic="true">
          {report && Icon && (
            <strong>
              <Icon size={19} weight="fill" aria-hidden="true" />
              {report.title}
            </strong>
          )}
        </div>
        {report && (
          <button
            type="button"
            className="diagnosis-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? '收起' : '详情'} <CaretDown size={13} />
          </button>
        )}
        <button
          type="button"
          className="diagnose"
          disabled={probing || disabled}
          onClick={() => void diagnose()}
        >
          {probing ? '正在检测…' : report ? '重新检测' : '一键诊断'}
        </button>
      </div>
      {expanded && report && (
        <div className="diagnosis-details">
          {!report.groups.length && report.tone !== 'idle' && (
            <div>当前没有在线群，仅检查基础连接。</div>
          )}
          {report.groups.map(({ title, id, check }) => (
            <RoomDetails
              key={id}
              title={
                report.groups.some((g) => g.title === title && g.id !== id)
                  ? title + ' · ' + id.slice(0, 6).toUpperCase()
                  : title
              }
              check={check}
            />
          ))}
          {report.notes.map((line, index) => (
            <div key={index}>{line}</div>
          ))}
        </div>
      )}
    </div>
  )
}
