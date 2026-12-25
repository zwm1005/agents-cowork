import React, { useEffect, useRef, useState } from 'react'
import { Cloud, UserCircle } from '@phosphor-icons/react'
import type { CloudStatus } from './cloud-types'
import './service-account.css'

export function useServiceAccount(
  official: boolean,
  showSettings: boolean,
  hasPeers: boolean,
  onLogin: () => void,
  notify: (message: string) => void
) {
  const [state, setState] = useState<CloudStatus>()
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState('')
  const version = useRef(0)
  const current = useRef({ onLogin, notify })
  current.current = { onLogin, notify }

  useEffect(() => {
    const request = ++version.current
    setMessage('')
    // 成员连通后读取已缓存的登录能力。仅打开官方设置时刷新用量，启动不申领访客资格。
    void window.desk.cloud
      .status(official && showSettings)
      .then((next) => {
        if (request === version.current) {
          setState(next)
        }
      })
      .catch(() => {
        if (request === version.current) {
          setMessage('无法读取账号信息，请解锁系统安全存储后重试')
        }
      })
  }, [official, showSettings, hasPeers])

  async function change(login: boolean) {
    if (pending || !official) {
      return
    }
    setPending(true)
    setMessage('')
    try {
      const next = login ? await window.desk.cloud.login() : await window.desk.cloud.logout()
      version.current++
      setState(next)
      if (login) {
        current.current.onLogin()
      }
      current.current.notify(login ? '已登录，个人中继资格已同步' : '已退出账号，本机资料已保留')
    } catch (e) {
      const error = e instanceof Error ? e.message : ''
      const reason = error.includes('原账号')
        ? '请登录本机资料绑定的原账号。其他账号请使用独立系统用户。'
        : error.includes('尚未开放')
          ? '当前服务暂未开放登录，可继续使用访客额度'
          : login
            ? '未完成登录，请检查网络后重试'
            : '未能退出，请先暂离所有群并检查网络'
      setMessage(reason)
      current.current.notify(reason)
    } finally {
      setPending(false)
    }
  }
  return { state, pending, message, change }
}
type Account = ReturnType<typeof useServiceAccount>

export function AccountButton({ account, settings }: { account: Account; settings: () => void }) {
  const signed = account.state?.kind === 'account'
  const login = !signed && account.state?.loginAvailable === true
  return (
    <button
      type="button"
      className="account-entry"
      disabled={account.pending}
      onClick={login ? () => void account.change(true) : settings}
    >
      <UserCircle size={19} />
      {account.pending
        ? '正在处理账号…'
        : signed
          ? '账号与中继用量'
          : login
            ? '登录'
            : '访客与中继用量'}
    </button>
  )
}

function amount(bytes: number) {
  if (bytes >= 1024 ** 3) {
    return Number((bytes / 1024 ** 3).toFixed(2)) + ' GiB'
  }
  if (bytes > 0 && bytes < 1024 ** 2 / 100) {
    return '< 0.01 MiB'
  }
  return Number((bytes / 1024 ** 2).toFixed(2)) + ' MiB'
}

export function ServiceSettings({
  account,
  selected,
  active,
  locked,
  choose,
}: {
  account: Account
  selected: boolean
  active: boolean
  locked: boolean
  choose: (official: boolean) => void
}) {
  const { state, pending, message } = account
  const signed = state?.kind === 'account'
  const used = state?.usedBytes ?? 0
  const limit = state?.limitBytes
  const available = state?.configured === true
  return (
    <section className="service-options" aria-label="协作服务">
      <div className="service-head">
        <b>
          <Cloud size={18} />
          协作服务
        </b>
        <div className="service-mode" role="group" aria-label="服务来源">
          <button
            type="button"
            aria-pressed={selected}
            disabled={locked || pending || !available}
            onClick={() => choose(true)}
          >
            官方服务
          </button>
          <button
            type="button"
            aria-pressed={!selected}
            disabled={locked || pending}
            onClick={() => choose(false)}
          >
            自托管
          </button>
        </div>
      </div>
      {state?.configured === false && <p>此版本未配置官方服务。请在连接配置中填写自建服务地址。</p>}
      {selected && active && available && (
        <>
          <div className="service-session">
            <span>
              {signed
                ? '已登录 · 个人中继'
                : state.kind === 'expired'
                  ? '访客服务已失效，请检查服务设置'
                  : '访客模式 · 无需登录'}
            </span>
            {(signed || state.loginAvailable === true) && (
              <button
                type="button"
                className="text"
                disabled={pending || (signed && locked)}
                onClick={() => void account.change(!signed)}
              >
                {pending ? '请在浏览器中确认…' : signed ? '退出登录' : '登录'}
              </button>
            )}
          </div>
          {limit !== undefined && state.kind !== 'expired' && (
            <div className="service-usage">
              <div>
                {signed || state.expiresAt === null ? '本月' : '试用'}中继用量
                <span>
                  {amount(used)} / {amount(limit)}
                </span>
              </div>
              <progress
                value={Math.min(used, limit)}
                max={Math.max(limit, 1)}
                aria-label="中继用量"
              />
            </div>
          )}
          {state.relayEnabled === false && state.kind !== 'expired' && (
            <p>
              {limit !== undefined && used >= limit ? '中继额度已用完。' : '中继暂不可用。'}
              自动模式仍可尝试直连。
            </p>
          )}
          {state.kind === 'guest' && state.expiresAt && (
            <p>访客资格有效至 {new Date(state.expiresAt * 1000).toLocaleString('zh-CN')}</p>
          )}
          {state.memoryOnly && <p>系统安全存储不可用，登录状态只在本次运行有效。</p>}
          {signed ? (
            <p>本机资料已绑定原账号。切换账号请使用独立系统用户。</p>
          ) : state.loginAvailable !== true ? (
            <p>默认优先 P2P 直连。仅中继消耗额度，额度用完后仍可直连。</p>
          ) : (
            <p>首次登录后自动开通个人中继，换电脑登录同一账号可共享额度。</p>
          )}
        </>
      )}
      {selected !== active && <p>保存后生效。切换服务不会移除本机群记录。</p>}
      {locked && available && <p>切换服务或退出账号前，请先暂离所有群。</p>}
      {message && (
        <p className="warn" role="status">
          {message}
        </p>
      )}
    </section>
  )
}
