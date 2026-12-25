import { useMemo, useState } from 'react'
import type { Thread } from './client'
type Preference = { title?: string; pin?: boolean; hide?: boolean; read?: number; mobile?: boolean }
type Options = Record<string, Preference>
function load(key: string): Options {
  try {
    const obj = JSON.parse(localStorage.getItem(key) ?? '{}')
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      return Object.fromEntries(
        Object.entries(obj).filter(
          ([, p]) => p && typeof p === 'object' && (!('title' in p) || typeof p.title === 'string')
        )
      ) as Options
    }
  } catch {
    /* 本地存储可能不可用 */
  }
  return {}
}
export const threadKey = (t: Thread) => JSON.stringify([t.provider || 'codex', t.project, t.id])
export function useThreadOptions(device?: string) {
  const key = 'cowork.recents.' + device
  const [revision, refresh] = useState(0)
  const [filter, choose] = useState({ key, tab: '全部', workspace: '' })
  const prefs = useMemo(() => load(key), [key, revision])
  const get = (t: Thread) => prefs[threadKey(t)] ?? {}
  const update = (t: Thread, values: Preference) => {
    if (!device || !t.id) {
      return
    }
    prefs[threadKey(t)] = { ...get(t), ...values }
    try {
      localStorage.setItem(key, JSON.stringify(prefs))
      refresh((n) => n + 1)
    } catch {
      window.alert('浏览器无法保存本机偏好')
    }
  }
  const { tab, workspace } = filter.key === key ? filter : { tab: '全部', workspace: '' }
  return {
    get,
    update,
    tab,
    workspace,
    choose: (tab: string, workspace: string) => choose({ key, tab, workspace }),
  }
}
