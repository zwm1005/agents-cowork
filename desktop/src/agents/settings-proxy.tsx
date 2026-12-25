import { label as uiText } from '../language'
import { useEffect, useState } from 'react'
import {
  ArrowUpRight,
  CaretDown,
  SlidersHorizontal,
  WifiHigh,
  WarningCircle,
} from '@phosphor-icons/react'
import { agentAddress, proxyAddress, type ProxyAgent, type ProxyChoice } from '../proxy-address'
import type { ManagedAgent } from './management'
import { needsProxyChoice } from './settings-shared'

type Target = Pick<ManagedAgent, 'kind' | 'source'>
export type ProxyDraft = { mode: ProxyChoice['mode'] | 'pending'; address: string }
const choices = {
  off: ['直连', ArrowUpRight],
  auto: ['自动检测', WifiHigh],
  manual: ['手动代理', SlidersHorizontal],
} as const

function normalize(target: Target, value: string) {
  if (target.source === 'desktop' && (target.kind === 'codex' || target.kind === 'dsh')) {
    return agentAddress(target.kind, value)
  }
  const address = proxyAddress(value)
  return address && /^https?:/.test(address) ? address : undefined
}

export function proxyDraft(agent?: ManagedAgent): ProxyDraft {
  if (agent && needsProxyChoice(agent)) {
    return { mode: 'pending', address: '' }
  }
  const current = agent?.proxy
  if (!agent || !current) {
    return {
      mode: agent?.source === 'desktop' && agent.kind === 'codex' ? 'auto' : 'off',
      address: '',
    }
  }
  const address =
    'address' in current && current.address ? normalize(agent, current.address) : undefined
  if (current.mode === 'manual' && !address) {
    return { mode: 'pending', address: '' }
  }
  return { mode: current.mode, address: address ?? '' }
}

export function selectedProxy(target: Target, draft: ProxyDraft): ProxyChoice | undefined {
  if (draft.mode === 'manual') {
    const address = normalize(target, draft.address)
    return address ? { mode: 'manual', address } : undefined
  }
  if (draft.mode === 'off' || draft.mode === 'auto') {
    return { mode: draft.mode }
  }
}

export function ProxyChip({
  agent,
  edit,
  disabled,
}: {
  agent: ManagedAgent
  edit(): void
  disabled: boolean
}) {
  return <RouteChip name={agent.label} route={proxyDraft(agent)} edit={edit} disabled={disabled} />
}
export function RouteChip({
  name,
  route,
  edit,
  disabled,
}: {
  name: string
  route: ProxyDraft | ProxyChoice
  edit(): void
  disabled: boolean
}) {
  const mode = route.mode
  const address = 'address' in route ? route.address : undefined
  const [label, Icon] = mode === 'pending' ? (['待确认', WarningCircle] as const) : choices[mode]
  return (
    <button
      type="button"
      className={'am-proxy-chip ' + mode}
      disabled={disabled}
      onClick={edit}
      aria-label={name + ' 的网络代理，' + uiText(label)}
    >
      <Icon size={16} />
      <span>
        {uiText(label)}
        {mode === 'manual' && <small title={address}>{address}</small>}
      </span>
      <CaretDown size={13} />
    </button>
  )
}

function AutomaticProxy({ agent }: { agent: ProxyAgent }) {
  const [result, setResult] = useState('正在检测代理…')
  useEffect(() => {
    let canceled = false
    async function detect() {
      const sources = {
        codex: 'Codex 配置',
        dsh: 'DeepSeek Harness 配置',
        environment: '本机环境变量',
        system: '系统代理',
      }
      const info = await window.desk.agentProxy(agent, true).catch(() => undefined)
      if (canceled) {
        return
      }
      if (info?.source === 'direct') {
        setResult('未检测到可用代理，将直连。')
        return
      }
      if (info?.enabled && info.source !== 'manual' && info.source !== 'unavailable') {
        const address = agentAddress(agent, info.address)
        if (address && Object.hasOwn(sources, info.source)) {
          setResult(uiText(sources[info.source]) + ' · ' + address)
          return
        }
      }
      setResult('无法识别代理，请检查本机配置或手动填写。')
    }
    void detect()
    return () => {
      canceled = true
    }
  }, [agent])
  return <p role="status">{uiText(result)}</p>
}

export function ProxyFields({
  target,
  value,
  change,
  compact = false,
}: {
  target: Target
  value: ProxyDraft
  change(value: ProxyDraft): void
  compact?: boolean
}) {
  const choice = selectedProxy(target, value)
  const builtin = target.source === 'desktop'
  const manual = value.mode === 'manual'
  return (
    <fieldset className={'am-proxy-fields' + (compact ? ' compact' : '')}>
      <legend>{compact ? '网络代理' : '代理方式'}</legend>
      <div className="am-proxy-modes">
        {(Object.keys(choices) as ProxyChoice['mode'][]).map((mode) => {
          const [label, Icon] = choices[mode]
          return (
            <label key={mode}>
              <input
                type="radio"
                name="agent-proxy"
                value={mode}
                checked={value.mode === mode}
                onChange={() => change({ ...value, mode })}
              />
              <Icon size={16} />
              {uiText(label)}
            </label>
          )
        })}
      </div>
      {manual && (
        <label className="am-proxy-address">
          代理地址
          <input
            value={value.address}
            maxLength={512}
            autoComplete="off"
            spellCheck={false}
            aria-label="代理地址"
            placeholder="7897 或 http://127.0.0.1:7897"
            aria-invalid={!!value.address && !choice}
            onChange={(event) => change({ ...value, address: event.target.value })}
          />
          {!choice && value.address ? (
            <small role="alert">
              请填写有效端口或{builtin ? '' : ' HTTP(S) '}代理地址，不能包含账号、密码或路径。
            </small>
          ) : (
            <small>
              {choice?.mode === 'manual' && value.address.trim() !== choice.address
                ? '将使用 ' + choice.address
                : '仅填端口时默认使用本机地址。请勿填写账号或密码。'}
            </small>
          )}
        </label>
      )}
      {value.mode === 'pending' && (
        <p className="am-proxy-pending">
          {builtin
            ? '无法读取原有代理配置，请重新选择联网方式。'
            : '原代理无法自动迁移，请确认此实例的联网方式。'}
        </p>
      )}
      {value.mode === 'off' && !compact && <p>这个 Agent 将直接连接目标服务。</p>}
      {value.mode === 'auto' && (
        <p>
          {builtin
            ? '依次检查本程序配置、本机环境和系统代理。'
            : target.kind === 'a2a'
              ? '按目标服务的系统代理设置连接。仅当系统指定直连时才直连。'
              : '根据本机环境或系统代理自动选择连接方式。'}
        </p>
      )}
      {value.mode === 'auto' &&
        builtin &&
        (target.kind === 'codex' || target.kind === 'dsh') &&
        typeof window.desk.agentProxy === 'function' && <AutomaticProxy agent={target.kind} />}
      {manual && <p>只使用这里填写的代理。连接失败时停止，不自动改为直连。</p>}
      {compact && target.kind === 'claude' && <p>仅改变程序的联网方式，不切换模型网关。</p>}
    </fieldset>
  )
}
