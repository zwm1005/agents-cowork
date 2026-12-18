import { existsSync, lstatSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import type { Selection } from './store'

// 0.23.0 起的原生启动器都认识 trial 和 good。不要依赖新版本才提供的 store 方法。
// 只有从签名更新目录加载的版本能回退，完整安装包始终是最后一道兜底。
export function watchLaunch(
  selected: Selection,
  confirm: () => void,
  restart: () => void,
  timeoutMs = 90_000
) {
  let state: 'pending' | 'restarting' | 'ready' = 'pending'
  function recover() {
    if (state === 'restarting') {
      return true
    }
    if (state !== 'pending' || !selected.directory) {
      return false
    }
    const trial = join(selected.directory, 'trial')
    const good = join(selected.directory, 'good')
    try {
      // 此前启动过的更新若再次初始化失败，也要让旧启动器和 MCP 跳过它。
      if (existsSync(good)) {
        renameSync(good, trial)
      }
      if (!lstatSync(trial).isFile() || existsSync(good)) {
        return false
      }
    } catch {
      // 无法确保下次启动会跳过故障版本时，禁止反复重启。
      return false
    }
    state = 'restarting'
    clearTimeout(timer)
    restart()
    return true
  }
  // 曾经可用的版本可能正在等待用户解锁钥匙串，超时只针对首次试运行。
  const timer = selected.trial ? setTimeout(recover, timeoutMs) : undefined
  timer?.unref()
  return {
    recover,
    ready() {
      if (state !== 'pending') {
        return
      }
      try {
        confirm()
        state = 'ready'
        clearTimeout(timer)
      } catch (err) {
        if (!recover()) {
          throw err
        }
      }
    },
  }
}
