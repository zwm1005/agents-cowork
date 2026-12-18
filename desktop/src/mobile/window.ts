import { BrowserWindow, clipboard, dialog, ipcMain, safeStorage } from 'electron'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import qrcode from 'qrcode-generator'
import { z } from 'zod'
import { addresses, certificate, MobileBridge, type Saved } from './bridge'
import { connectCodex, type Scope } from './catalog'
import type { NetworkProvider } from '../codex-network'

const commands = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({
    action: z.literal('pair'),
    host: z.string(),
    projects: z.array(z.string()).min(1),
    remember: z.boolean(),
  }),
  z.strictObject({ action: z.literal('copy') }),
  z.strictObject({ action: z.literal('resume') }),
  z.strictObject({ action: z.literal('stop') }),
  z.strictObject({ action: z.literal('forget') }),
])

export class MobileWindow {
  private window?: BrowserWindow
  private rpc?: Awaited<ReturnType<typeof connectCodex>>
  private bridge?: MobileBridge
  private scope?: Scope
  private active?: Saved
  private ticket?: { link: string; expires: number; copied?: boolean }
  private file: string
  private busy = false
  private generation = 0
  private url = pathToFileURL(join(__dirname, 'mobile.html')).href
  constructor(
    private home: string,
    private locate: () => Promise<string>,
    data: string,
    private getNetwork?: NetworkProvider
  ) {
    this.file = join(data, 'personal-iphone.dat')
    ipcMain.handle('phone-action', async (event, input) => {
      if (
        event.sender !== this.window?.webContents ||
        event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame?.url !== this.url ||
        this.busy
      ) {
        return { error: '请稍后再试' }
      }
      this.busy = true
      try {
        return await this.run(commands.parse(input))
      } catch (error) {
        return {
          error:
            error instanceof Error && error.message.includes('Codex')
              ? '请确认 Codex 已登录并支持项目及历史读取，再刷新列表。'
              : '操作未完成，请检查网络地址、账号、目录和钥匙串权限。',
        }
      } finally {
        this.busy = false
      }
    })
  }

  open() {
    if (this.window) {
      this.window.show()
      this.window.focus()
      return
    }
    const win = (this.window = new BrowserWindow({
      width: 600,
      height: 756,
      minHeight: 610,
      minWidth: 500,
      title: '我的 iPhone',
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        preload: join(__dirname, 'mobile-preload.cjs'),
      },
    }))
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (e) => e.preventDefault())
    win.on('closed', () => {
      this.window = undefined
      if (!this.active) {
        this.stop()
      }
    })
    void win.loadURL(this.url)
  }

  stop() {
    this.generation++
    this.clearTicket()
    this.bridge?.close()
    this.bridge = undefined
    this.active = undefined
    this.rpc?.close()
    this.rpc = undefined
    this.scope = undefined
  }

  private clearTicket() {
    const ticket = this.ticket
    if (ticket?.copied) {
      void clipboard
        .readText()
        .then((value) => {
          if (value === ticket.link) {
            clipboard.clear()
          }
        })
        .catch(() => {})
    }
    this.ticket = undefined
  }

  private async run(input: z.infer<typeof commands>) {
    if (input.action === 'stop' || input.action === 'forget') {
      this.stop()
      if (input.action === 'forget') {
        rmSync(this.file, { force: true })
      }
      return { reload: true }
    }
    if (input.action === 'copy') {
      if (this.ticket && this.ticket.expires > Date.now()) {
        this.ticket.copied = true
        await clipboard.writeText(this.ticket.link)
        return { copied: true }
      }
      return { error: '二维码已过期' }
    }
    const generation = this.generation
    const valid = () => generation === this.generation && !!this.window
    if (!this.rpc || this.rpc.closed) {
      if (this.bridge) {
        this.stop()
        return { reload: true }
      }
      const rpc = await connectCodex(await this.locate(), this.home, this.getNetwork)
      if (!valid()) {
        rpc.close()
        return {}
      }
      this.rpc = rpc
    }
    const catalog = this.rpc.catalog
    if (input.action === 'list') {
      const list = await catalog.list()
      this.scope = { owner: list.owner, projects: list.projects.map((p) => p.fingerprint) }
      const selected = this.active?.grant.scope
      if (
        selected &&
        (selected.owner !== list.owner ||
          selected.projects.some((id) => !this.scope!.projects.includes(id)))
      ) {
        this.stop()
        rmSync(this.file, { force: true })
        return { reload: true }
      }
      return {
        account: list.label,
        unavailable: list.unavailable,
        partial: !list.local?.complete,
        projects: list.projects.map((p) => ({
          id: p.fingerprint,
          name: p.name,
          path: p.roots.join(' · '),
        })),
        hosts: addresses(),
        saved: existsSync(this.file),
        active: selected?.projects,
        host: this.active?.host,
      }
    }
    if (this.bridge || !this.scope) {
      return { error: '请先停止现有连接或重新读取项目' }
    }
    const resume: Saved | undefined =
      input.action === 'resume'
        ? JSON.parse(safeStorage.decryptString(readFileSync(this.file)))
        : undefined
    if (!resume && existsSync(this.file)) {
      return { error: '请先解除已保存的配对' }
    }
    const scope = resume?.grant.scope ?? {
      owner: this.scope.owner,
      projects: input.action === 'pair' ? [...new Set(input.projects)] : [],
    }
    const info = await catalog.list(scope)
    const host = resume?.host ?? (input.action === 'pair' ? input.host : '')
    const remember = !!resume || (input.action === 'pair' && input.remember)
    if (remember && !safeStorage.isEncryptionAvailable()) {
      return { error: '钥匙串不可用，可取消勾选“记住配对”后重试。' }
    }
    const identity = resume?.identity ?? (await certificate())
    if (!valid()) {
      return {}
    }
    const bridge = new MobileBridge(catalog, identity, {
      confirm: async (code) => {
        const win = this.window
        if (!win || !valid()) {
          return false
        }
        win.show()
        const { response } = await dialog.showMessageBox(win, {
          type: 'question',
          buttons: ['拒绝', '允许只读访问'],
          defaultId: 0,
          cancelId: 0,
          message: '与 iPhone 核对短码  ' + code,
          detail:
            '仅在两端短码一致时允许。手机将能阅读所选项目的会话正文。\n' +
            info.label +
            '\n' +
            info.projects.map((p) => p.name).join('、'),
        })
        this.clearTicket()
        if (response !== 1 && valid()) {
          setTimeout(() => {
            if (this.bridge === bridge && !this.active) {
              this.stop()
              this.window?.webContents.send('phone-changed')
            }
          }, 300)
        }
        return response === 1 && valid()
      },
      changed: (state) => {
        if (!valid() && state) {
          throw Error('连接已关闭')
        }
        if (state && remember) {
          const tmp = this.file + '.tmp'
          writeFileSync(tmp, safeStorage.encryptString(JSON.stringify(state)), { mode: 0o600 })
          renameSync(tmp, this.file)
        } else if (!state) {
          rmSync(this.file, { force: true })
        }
        this.active = state ?? undefined
        if (state) {
          this.window?.webContents.send('phone-changed')
        } else {
          setTimeout(() => {
            if (this.bridge === bridge) {
              this.stop()
              this.window?.webContents.send('phone-changed')
            }
          }, 250)
        }
      },
    })
    await bridge.start(host, resume?.port, resume?.grant)
    if (!valid()) {
      bridge.close()
      return {}
    }
    this.bridge = bridge
    if (resume) {
      this.active = resume
      return { reload: true }
    }
    this.ticket = bridge.invite(scope)
    const qr = qrcode(0, 'M')
    qr.addData(this.ticket.link)
    qr.make()
    setTimeout(() => {
      if (this.bridge === bridge && !this.active) {
        this.stop()
        this.window?.webContents.send('phone-changed')
      }
    }, 120000).unref()
    return { qr: qr.createDataURL(5), expires: this.ticket.expires }
  }
}
