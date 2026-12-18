import { services } from '../services'
import { compare, maxManifest, readManifest, type Selection, type UpdateStore } from './store'

type Status = {
  phase:
    | 'off'
    | 'idle'
    | 'checking'
    | 'current'
    | 'available'
    | 'downloading'
    | 'ready'
    | 'error'
    | 'manual'
  version?: string
  notes?: string
  progress?: number
  message?: string
}
export type UpdateState = Status & { automatic: boolean }

const base = services.tasks + 'desktop/'
export class UpdateClient {
  private current: Status = { phase: 'idle' }
  private pending?: Promise<UpdateState>
  private timer?: ReturnType<typeof setTimeout>
  private started = false
  private closed = false
  private enabled = true
  private cancel?: AbortController
  constructor(
    private store: UpdateStore,
    readonly selection: Selection,
    private token: string,
    private notify: (state: UpdateState) => void,
    private request = fetch
  ) {
    if (selection.failed) {
      this.current = this.recovered()
    }
  }
  private recovered(): Status {
    return { phase: 'error', message: '上次更新未能启动，已恢复可用版本。' }
  }
  get status(): UpdateState {
    return { ...this.current, automatic: this.enabled }
  }
  private set(state: Status) {
    this.current = state
    const status = this.status
    if (!this.closed) {
      this.notify(status)
    }
    return status
  }
  start() {
    if (!this.started) {
      this.started = true
      this.schedule(8000)
    }
  }
  setAutomatic(enabled: boolean) {
    if (enabled === this.enabled || this.closed) {
      return this.status
    }
    this.enabled = enabled
    if (!enabled) {
      clearTimeout(this.timer)
      this.cancel?.abort()
      this.cancel = undefined
      this.pending = undefined
    } else {
      this.schedule(0)
    }
    // 已完整验签的版本仍在下次启动时生效。关闭开关只取消未完成的传输。
    if (!enabled && ['checking', 'downloading', 'error'].includes(this.current.phase)) {
      return this.set(this.selection.failed ? this.recovered() : { phase: 'idle' })
    }
    return this.set(this.current)
  }
  private schedule(delay: number) {
    clearTimeout(this.timer)
    if (this.started && this.enabled && !this.closed && this.current.phase !== 'ready') {
      this.timer = setTimeout(() => void this.check(), delay)
      this.timer.unref()
    }
  }
  close() {
    this.closed = true
    clearTimeout(this.timer)
    this.cancel?.abort()
  }
  check(requestedVersion?: string) {
    if (this.closed || this.current.phase === 'ready') {
      return Promise.resolve(this.status)
    }
    if (!this.pending) {
      clearTimeout(this.timer)
      const controller = new AbortController()
      this.cancel = controller
      this.pending = this.download(controller.signal, requestedVersion)
        .catch(() => {
          if (controller.signal.aborted) {
            return this.status
          }
          const message = this.enabled
            ? '更新检查或校验失败，稍后会自动重试。'
            : '更新检查或校验失败，请手动重试。'
          return this.set({ phase: 'error', message })
        })
        .finally(() => {
          if (this.cancel === controller) {
            this.cancel = undefined
            this.pending = undefined
            this.schedule((this.current.phase === 'error' ? 15 : 240) * 60000)
          }
        })
    }
    return this.pending
  }
  private async get(
    signal: AbortSignal,
    file: string,
    limit: number,
    progress?: (n: number) => void
  ) {
    const res = await this.request(base + file, {
      headers: { Authorization: 'Bearer ' + this.token },
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(progress ? 120000 : 15000)]),
    })
    if (res.status !== 200 || !res.body || Number(res.headers.get('content-length')) > limit) {
      await res.body?.cancel()
      throw Error('下载失败')
    }
    let total = 0
    const chunks: Uint8Array[] = []
    const reader = res.body.getReader()
    for (;;) {
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) {
        break
      }
      total += value.byteLength
      if (total > limit) {
        await reader.cancel()
        throw Error('更新包过大')
      }
      chunks.push(value)
      progress?.(Math.floor((100 * total) / limit))
    }
    return Buffer.concat(chunks)
  }
  private async download(signal: AbortSignal, requestedVersion?: string) {
    this.set({ phase: 'checking' })
    const metadata = await this.get(signal, 'latest.json', maxManifest)
    signal.throwIfAborted()
    const info = readManifest(metadata, this.store.publicKey)
    if (compare(info.version, this.selection.version) <= 0) {
      return this.set({ phase: 'current' })
    }
    if (this.selection.failed && compare(info.version, this.selection.failed) <= 0) {
      return this.set(this.recovered())
    }
    const description = { version: info.version, notes: info.notes }
    if (info.electron !== this.store.electron) {
      return this.set({ phase: 'manual', ...description, message: '此版本需要安装新版桌面程序。' })
    }
    if (!this.store.staged(info)) {
      if (!this.enabled && info.version !== requestedVersion) {
        return this.set({ phase: 'available', ...description })
      }
      const show = (progress: number) => {
        if (progress !== this.current.progress) {
          this.set({ phase: 'downloading', ...description, progress })
        }
      }
      show(0)
      const bytes = await this.get(signal, info.sha256 + '.gz', info.bytes, show)
      signal.throwIfAborted()
      this.store.install(metadata, bytes, this.selection.version)
    }
    return this.set({ phase: 'ready', ...description })
  }
}
