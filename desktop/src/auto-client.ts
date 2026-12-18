import type { Pulse } from './tasks/activity'
import type { Bridge, Item, AutoInput } from './protocol'
import type { Group } from './group'
import { resultState } from './conversation'

type Update = (fn: (items: Item[]) => Item[]) => void

// 每个已连接的群持有独立实例。换网时只向同一群已认证的原发送人补交回答。
export class AutoClient {
  private pending = new Map<
    string,
    { device: string; text: string; channel?: string; attempt?: number; manual?: boolean }
  >()
  private room?: string
  private allowed: string[] = []
  private stopped = false
  constructor(
    private bridge: Bridge,
    private group: Group,
    private update: Update
  ) {}
  policy(room: string, allowed: string[]) {
    if (this.stopped) {
      return
    }
    this.room = room
    this.allowed = allowed
    for (const [id, entry] of this.pending) {
      if (!entry.manual && !allowed.includes(entry.device)) {
        this.pending.delete(id)
        this.patch(id, {
          automation: 'manual',
          cancelled: true,
          autoNote: '授权已取消，未继续发送',
        })
      }
    }
  }
  private patch(id: string, props: Partial<Item>) {
    if (!this.stopped) {
      this.update((rows) => rows.map((row) => (row.id === id ? { ...row, ...props } : row)))
    }
  }
  accepted(data: Pick<AutoInput, 'room' | 'id' | 'device'> & { threadId?: string }) {
    if (this.stopped || this.room !== data.room || !this.allowed.includes(data.device)) {
      return
    }
    if (data.threadId) {
      this.patch(data.id, { threadId: data.threadId })
      return
    }
    this.patch(data.id, { intent: 'task', accepted: true, automation: 'running' })
    try {
      this.group.send(data.device, { type: 'accepted', project: this.group.project, id: data.id })
    } catch {
      // 离线时保留最终回答，等待同一设备重连。
    }
  }
  report(device: string, id: string, progress: Pulse) {
    if (this.stopped || !this.allowed.includes(device)) {
      return
    }
    try {
      this.group.send(device, { type: 'activity', project: this.group.project, id, progress })
    } catch {
      // 丢失的进度不排队，设备恢复后只发送新心跳。
    }
  }
  restore(items: Item[]) {
    for (const row of items) {
      if (
        row.type !== 'task' ||
        row.mine ||
        !row.peer ||
        !row.result ||
        row.reported ||
        row.cancelled
      ) {
        continue
      }
      const manual = row.automation !== 'ready' && row.automation !== 'sent'
      this.pending.set(row.id, { device: row.peer, text: row.result, manual })
    }
    if (this.room) {
      this.policy(this.room, this.allowed)
    }
  }
  manual(id: string, device: string, text: string, localOutcome?: Item['localOutcome']) {
    this.patch(id, { result: text, resultAt: Date.now(), autoNote: undefined, localOutcome })
    this.pending.set(id, { device, text, manual: true })
    this.flush()
  }
  delivered(id: string) {
    this.pending.delete(id)
  }
  flush() {
    if (this.stopped) {
      return
    }
    for (const [id, job] of this.pending) {
      const channel = this.group.channel(job.device)
      if (
        !channel ||
        (channel === job.channel && Date.now() - (job.attempt ?? 0) < 15000) ||
        (!job.manual && !this.allowed.includes(job.device))
      ) {
        continue
      }
      try {
        const delivery = this.group.send(job.device, {
          type: 'result',
          project: this.group.project,
          id,
          text: job.text,
        })
        job.channel = channel
        job.attempt = Date.now()
        if (job.manual) {
          continue
        }
        this.patch(id, {
          result: job.text,
          automation: 'sent',
          channel,
          ...(delivery === 'preview'
            ? { autoNote: '对方版本只支持接收前 2400 字以内的预览，请对方升级后重新提问。' }
            : {}),
        })
      } catch {
        // 下次心跳检查原设备是否已重新连通。
      }
    }
  }
  async receive(id: string, device: string, text: string, image?: string, replyTo?: string) {
    const room = this.room
    if (!room || this.stopped || !this.allowed.includes(device)) {
      return
    }
    this.patch(id, { automation: 'checking' })
    try {
      const reply = await this.bridge.runAuto({
        room,
        device,
        id,
        text,
        ...(image ? { image } : {}),
        ...(replyTo ? { replyTo } : {}),
        project: this.group.project,
      })
      if (this.stopped) {
        return
      }
      if (!this.allowed.includes(device)) {
        this.patch(id, { automation: 'manual', autoNote: '已停止自动处理', accepted: false })
      } else if (reply.kind === 'manual') {
        this.patch(id, { automation: 'manual', autoNote: reply.note, accepted: false })
      } else if (reply.kind === 'result') {
        this.patch(id, {
          ...resultState(reply.text, reply.outcome),
          result: reply.text,
          resultAt: Date.now(),
          threadId: reply.threadId,
          automation: 'ready',
          autoNote: reply.note,
        })
        this.pending.set(id, { device, text: reply.text })
        this.flush()
      } else {
        this.patch(id, {
          automation: undefined,
          intent: reply.kind,
          autoNote: undefined,
        })
      }
    } catch {
      this.patch(id, {
        automation: 'manual',
        autoNote: '自动处理失败，请人工核对',
        accepted: false,
      })
    }
  }
  stop() {
    this.stopped = true
    this.pending.clear()
    this.allowed = []
  }
}
