import type { Item } from './protocol'
import type { Group } from './group'

export function waiting(m: Item) {
  return (
    m.type === 'task' && !m.cancelled && (m.mine ? !m.ack && !m.result : !!m.result && !m.reported)
  )
}

// 唯一键为群及消息编号。临时连接编号不持久化，重连仍以签名名单中的设备为准。
export class Outbox {
  private attempts = new Map<string, { channel: string; at: number }>()
  constructor(
    private group: Group,
    private patch: (id: string, data: Partial<Item>) => void
  ) {}
  done(id: string) {
    this.attempts.delete(id)
  }
  flush(items: Item[]) {
    for (const row of items) {
      if (!row.mine || !waiting(row) || row.type !== 'task' || !row.peer) {
        continue
      }
      const { id, text, image, project, replyTo, peer } = row
      const channel = this.group.channel(peer)
      const previous = this.attempts.get(id)
      if (!channel || (previous?.channel === channel && Date.now() - previous.at < 15000)) {
        continue
      }
      this.attempts.set(id, { channel, at: Date.now() })
      try {
        this.group.send(peer, {
          type: 'task',
          id,
          text,
          project,
          ...(row.workShare === 'auto' ? { publicTask: true } : {}),
          ...(image ? { image } : {}),
          ...(replyTo ? { replyTo } : {}),
        })
        if (row.queued || row.channel !== channel || row.autoNote) {
          this.patch(id, { queued: false, channel, autoNote: undefined })
        }
      } catch (e) {
        const upgrade = e instanceof Error && e.message.startsWith('upgrade-')
        const autoNote = upgrade ? '请对方升级客户端后重试' : '通道忙，稍后重试'
        if (row.autoNote !== autoNote) {
          this.patch(id, { queued: true, autoNote })
        }
      }
    }
  }
}
