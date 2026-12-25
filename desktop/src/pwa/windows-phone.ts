import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { windowsServer } from '../windows-codex'
import { windowsDsh } from '../windows-dsh'
import { invitation, phoneList, type PhoneState } from './management'
import { openPhoneService } from './phone-service'
import type { NetworkProvider } from '../codex-network'
import type { State } from './link'
import type { PhoneBridge } from './agent-bridge'

type Storage = Pick<
  typeof import('electron').safeStorage,
  'isEncryptionAvailable' | 'encryptString' | 'decryptString'
>

// 仅主进程可管理配对，不监听本机端口，不创建跨用户的管理管道。
export class WindowsPhone {
  private readonly file: string
  private service?: Awaited<ReturnType<typeof openPhoneService>>
  private starting?: Promise<boolean>
  private stopped = false
  private timer?: NodeJS.Timeout

  constructor(
    private directory: string,
    private home: () => string,
    private storage: Storage,
    private open = openPhoneService,
    private getNetwork?: NetworkProvider,
    private getDshNetwork?: NetworkProvider,
    private agentBridge?: () => PhoneBridge
  ) {
    this.file = join(directory, 'identity.dat')
  }

  private load = (): State | undefined => {
    if (!this.storage.isEncryptionAvailable()) {
      throw Error('本机加密不可用')
    }
    if (existsSync(this.file)) {
      return JSON.parse(this.storage.decryptString(readFileSync(this.file)))
    }
  }

  private save = (state: State, create = false) => {
    if (this.stopped || !this.storage.isEncryptionAvailable()) {
      throw Error('无法保存配对信息')
    }
    const data = this.storage.encryptString(JSON.stringify(state))
    mkdirSync(this.directory, { recursive: true })
    if (create) {
      writeFileSync(this.file, data, { flag: 'wx' })
      return
    }
    writeFileSync(this.file + '.new', data)
    renameSync(this.file + '.new', this.file)
  }

  start(enable = false): Promise<boolean> {
    if (this.stopped || (!enable && !existsSync(this.file))) {
      return Promise.resolve(false)
    }
    if (this.service) {
      return Promise.resolve(true)
    }
    if (!this.starting) {
      clearTimeout(this.timer)
      this.starting = this.connect().finally(() => {
        this.starting = undefined
      })
    }
    return this.starting
  }

  private async connect() {
    try {
      const [binary, dsh] = await Promise.all([
        windowsServer().catch(() => ''),
        windowsDsh(this.getDshNetwork).catch(() => undefined),
      ])
      if (this.stopped) {
        return false
      }
      const service = await this.open(
        binary,
        this.home(),
        dsh,
        this.load,
        this.save,
        false,
        this.getNetwork,
        this.directory,
        this.agentBridge?.()
      )
      if (this.stopped) {
        service.close()
        return false
      }
      this.service = service
      this.timer = setInterval(() => {
        service.tasks.sweep()
        if (service.codex?.closed) {
          service.close()
          this.service = undefined
          this.retry()
        }
      }, 5000)
      return true
    } catch {
      this.retry()
      return false
    }
  }

  private retry() {
    clearTimeout(this.timer)
    if (!this.stopped && existsSync(this.file)) {
      this.timer = setTimeout(() => void this.start(), 25000)
    }
  }

  async read(refresh = false): Promise<PhoneState> {
    const current = this.service
    if (current) {
      const data = await current.link.management(refresh)
      if (this.service === current) {
        return phoneList.parse({ ...data, connected: current.registry.connected })
      }
    }
    return { error: existsSync(this.file) ? 'offline' : 'unconfigured' }
  }

  async invite(rotate: boolean) {
    const current = this.service
    if (current) {
      const value = current.link.invite(rotate === true)
      if ((await current.registry.sync(true)) && current === this.service) {
        return invitation.parse(value)
      }
    }
    throw Error('无法登记这台电脑，请检查网络和网关连接')
  }

  async decide(input: unknown) {
    const current = this.service
    if (!current) {
      return false
    }
    const reply = await current.link.review(input, () => current === this.service)
    await current.registry.sync()
    return reply.ok === true
  }

  close() {
    this.stopped = true
    clearTimeout(this.timer)
    this.service?.close()
    this.service = undefined
  }
}
