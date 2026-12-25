import { app, Menu, Notification, Tray, nativeImage } from 'electron'
import type { Arrival } from './protocol'
import { join } from 'node:path'
import { z } from 'zod'

const counter = z.number().int().nonnegative()
const snapshot = z.strictObject({
  title: z.string().max(100),
  online: counter,
  pending: counter,
  unread: counter,
})
const mac = process.platform === 'darwin'
export class Background {
  private tray?: Tray
  private agentPort?: number
  agentService(port?: number) {
    this.agentPort = port
    this.refresh()
  }
  private notices = new Set<Notification>()
  private summary = { title: '暂离', online: 0, pending: 0, unread: 0 }
  constructor(
    private show: () => void,
    private settings: () => void,
    private leave: () => void,
    private phone?: () => void
  ) {}
  get enabled() {
    return !!this.tray
  }
  get login() {
    return (
      app.isPackaged && app.getLoginItemSettings(mac ? {} : { args: ['--background'] }).openAtLogin
    )
  }
  setLogin(enabled: boolean) {
    if (enabled !== this.login && app.isPackaged && this.tray) {
      app.setLoginItemSettings({ openAtLogin: enabled, ...(mac ? {} : { args: ['--background'] }) })
    }
    this.refresh()
  }
  start() {
    if (app.isPackaged && process.platform === 'win32') {
      app.setAppUserModelId('io.github.zwm1005.agentscowork')
    }
    if (!app.isPackaged && !process.env.DESK_TEST_TRAY) {
      return false
    }
    try {
      const icon = nativeImage
        .createFromPath(join(__dirname, 'tray.png'))
        .resize({ width: mac ? 18 : 24 })
      if (icon.isEmpty()) {
        return false
      }
      this.tray = new Tray(icon)
      if (!mac) {
        this.tray.on('click', this.show)
      }
      this.refresh()
      return (
        app.isPackaged &&
        (process.argv.includes('--background') ||
          (mac && app.getLoginItemSettings().wasOpenedAtLogin))
      )
    } catch {
      this.close()
      return false
    }
  }
  alert(message: Arrival, open: () => void) {
    // 隔离测试不向系统投递提醒。系统禁用通知时仍有应用内提醒和托盘未读数。
    try {
      if (!app.isPackaged || !Notification.isSupported()) {
        return
      }
      const notice = new Notification({
        title: message.title,
        body: '来自 @' + message.from + '，点击查看',
      })
      const release = () => {
        clearTimeout(timer)
        this.notices.delete(notice)
      }
      const timer = setTimeout(release, 120000).unref()
      notice.once('close', release)
      notice.once('failed', release)
      notice.once('click', () => {
        release()
        open()
      })
      this.notices.add(notice)
      notice.show()
    } catch {
      // 系统通知服务不可用时不影响消息确认。
    }
  }
  update(data: unknown) {
    const parsed = snapshot.safeParse(data)
    if (parsed.success && JSON.stringify(parsed.data) !== JSON.stringify(this.summary)) {
      this.summary = parsed.data
      this.refresh()
    }
  }
  private refresh() {
    if (!this.tray) {
      return
    }
    const { title, online, pending, unread } = this.summary
    const status = title + ' · ' + online + ' 人在线'
    const count = unread + ' 未读 · ' + pending + ' 待送达'
    if (mac) {
      this.tray.setTitle(unread ? String(Math.min(99, unread)) + (unread > 99 ? '+' : '') : '')
    }
    const agent = this.agentPort ? '已允许外部 Agent 调用 CoWork · 端口 ' + this.agentPort : ''
    this.tray.setToolTip(['Agents CoWork', status, count, agent].filter(Boolean).join('\n'))
    this.tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '打开 Agents CoWork', click: this.show },
        { type: 'separator' },
        { label: status, enabled: false },
        { label: count, enabled: false },
        ...(agent ? [{ label: agent, enabled: false }] : []),
        { type: 'separator' },
        { label: '手机配对…', visible: !!this.phone, click: this.phone },
        { label: '设置', click: this.settings },
        { label: '暂离当前群…', enabled: online > 0, click: this.leave },
        {
          label: '登录时启动',
          type: 'checkbox',
          checked: this.login,
          enabled: app.isPackaged,
          click: (item) => this.setLogin(item.checked),
        },
        { type: 'separator' },
        { label: '退出 Agents CoWork', click: () => app.quit() },
      ])
    )
  }
  close() {
    for (const notice of this.notices) {
      notice.close()
    }
    this.notices.clear()
    this.tray?.destroy()
    this.tray = undefined
  }
}
