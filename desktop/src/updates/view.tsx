import { useEffect, useState } from 'react'
import { ArrowClockwise, DownloadSimple } from '@phosphor-icons/react'
import type { Bridge } from '../protocol'
import type { UpdateState } from './client'
import './view.css'

function describe(state: UpdateState) {
  if (state.message) {
    return state.message
  }
  switch (state.phase) {
    case 'ready':
      return 'v' + state.version + ' 已就绪，下次启动自动更新'
    case 'downloading':
      return '正在下载 v' + state.version + ' · ' + state.progress + '%'
    case 'checking':
      return '正在检查更新…'
    case 'available':
      return '发现新版本 v' + state.version
    case 'current':
      return '已是最新版本'
    default:
      return state.automatic ? '启动后及每 4 小时检查一次' : '已关闭自动检查和下载'
  }
}

export function useUpdates(desk: Bridge, version: string) {
  const [state, setState] = useState<UpdateState>({ phase: 'off', automatic: false })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    const remove = desk.onUpdate(setState)
    void desk.updateStatus().then(setState)
    return remove
  }, [desk])
  const ready = state.phase === 'ready'
  const downloading = state.phase === 'downloading'
  const checking = state.phase === 'checking'
  const available = state.phase === 'available'
  const hasUpdate = ready || available || downloading || state.phase === 'manual'
  const dot = hasUpdate && <span className="update-dot" aria-hidden="true" />
  const action = ready
    ? '重启更新'
    : checking
      ? '检查中…'
      : downloading
        ? '下载中…'
        : available
          ? '下载更新'
          : '检查更新'
  const text = describe(state)
  const trigger = () => {
    if (ready) {
      void desk.restartForUpdate()
    } else {
      void desk.checkUpdate(available ? state.version : undefined)
    }
  }
  const toggle = async (enabled: boolean) => {
    setSaving(true)
    setError('')
    try {
      await desk.setAutomaticUpdates(enabled)
    } catch {
      setError('自动更新设置未保存，请重试。')
    } finally {
      setSaving(false)
    }
  }
  return {
    dot,
    hint: hasUpdate ? text : undefined,
    badge: (ready || downloading) && (
      <button
        type="button"
        className="settings update-badge"
        title={text}
        onClick={trigger}
        disabled={!ready}
      >
        {ready ? <ArrowClockwise size={19} /> : <DownloadSimple size={19} />}
        {ready ? '重启更新' : '下载更新'}
        <small>{ready ? 'v' + state.version : state.progress + '%'}</small>
      </button>
    ),
    settings: state.phase !== 'off' && (
      <section className="app-update" aria-label="软件更新">
        <div className="update-summary">
          <div>
            <strong>
              软件更新 {dot} <small>v{version}</small>
            </strong>
            <span role="status">{text}</span>
            {state.notes && <span>{state.notes}</span>}
            {downloading && <progress aria-label="下载进度" max="100" value={state.progress} />}
          </div>
          <button type="button" disabled={saving || checking || downloading} onClick={trigger}>
            {action}
          </button>
        </div>
        <div className="settings-options">
          <label className="auto-room">
            <span>
              自动下载更新
              <small id="update-hint">
                {state.automatic ? '下载完成后重启应用生效' : '发现新版后由你确认下载'} · 立即保存
              </small>
            </span>
            <input
              type="checkbox"
              role="switch"
              aria-label="自动下载更新"
              aria-describedby="update-hint"
              checked={state.automatic}
              disabled={saving}
              onChange={(event) => void toggle(event.target.checked)}
            />
          </label>
          {error && (
            <p role="alert" className="warn">
              {error}
            </p>
          )}
        </div>
      </section>
    ),
  }
}
