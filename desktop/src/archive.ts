import { readFileSync, lstatSync } from 'node:fs'
import { z } from 'zod'
import { projectID, taskID, peerID, nickname, namesFor, type SavedRoom } from './protocol'
import { taskMembers } from './tasks/work-access'

const config = z.strictObject({
  base: z.string().regex(/^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?\/tandem\/$/),
  token: z.string().regex(/^[a-f0-9]{64}$/),
  owner: peerID,
  project: projectID,
  room: z.string().regex(/^[a-f0-9]{8,32}$/),
})
const common = { id: taskID, at: z.number().int().positive(), sender: peerID }
const sync = z.strictObject({
  room: taskID,
  members: z
    .array(
      z.strictObject({
        device: peerID,
        name: nickname,
        online: z.boolean(),
        reachable: z.boolean(),
      })
    )
    .min(1)
    .max(8),
  messages: z
    .array(
      z.union([
        z.strictObject({
          ...common,
          recipient: z.null(),
          state: z.enum(['sent', 'received']),
          body: z.string().min(1).max(2400),
        }),
        z.strictObject({
          ...common,
          recipient: peerID,
          state: z.enum([
            'sent',
            'received',
            'delivered',
            'accepted',
            'replied',
            'returning',
            'confirmed',
          ]),
        }),
      ])
    )
    .max(16),
})
export type ArchiveSync = z.infer<typeof sync>

// 只有已配置的群主设备同步。永久凭据只在主进程使用，不交给网页或 WebRTC。
export class Archive {
  private config?: z.infer<typeof config>
  private membership?: { room: string; signature: string; retry?: NodeJS.Timeout }
  constructor(
    file: string,
    private request = fetch
  ) {
    try {
      const info = lstatSync(file)
      if (info.isFile() && info.nlink === 1 && info.size <= 4096 && !(info.mode & 0o077)) {
        this.config = config.parse(JSON.parse(readFileSync(file, 'utf8')))
      }
    } catch {
      // 未配置管理服务的设备继续使用点对点协作。
    }
  }
  enabled(room: SavedRoom) {
    const c = this.config
    return !!(
      c &&
      room.ownerKey &&
      room.self === c.owner &&
      room.project === c.project &&
      room.id.startsWith(c.room)
    )
  }
  // 仅供主进程任务客户端复用，这个返回值不能通过 IPC 传递。
  taskAccess(room: SavedRoom) {
    if (this.enabled(room)) {
      const { base, token } = this.config!
      return { base, token }
    }
  }
  // 名单在批准入群和恢复连接时单独同步，不依赖群聊窗口、消息归档或前台心跳。
  syncMembers(room: SavedRoom) {
    if (!this.enabled(room) || this.membership?.signature === room.directory.signature) {
      return
    }
    clearTimeout(this.membership?.retry)
    const job: NonNullable<Archive['membership']> = {
      room: room.id,
      signature: room.directory.signature,
    }
    this.membership = job
    const publish = async () => {
      try {
        const members = await taskMembers(room)
        if (this.membership === job) {
          z.strictObject({ ok: z.literal(true) }).parse(
            await this.send('membership', { room: room.id, members })
          )
        }
      } catch {
        if (this.membership === job) {
          job.retry = setTimeout(publish, 10000)
          job.retry.unref()
        }
      }
    }
    return publish()
  }
  disconnect(id: string) {
    if (this.membership?.room === id) {
      clearTimeout(this.membership.retry)
      this.membership = undefined
    }
  }
  private async send(action: 'open' | 'sync' | 'membership', data: object) {
    const c = this.config!
    const res = await this.request(c.base + 'api/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + c.token },
      body: JSON.stringify(data),
      redirect: 'error',
      signal: AbortSignal.timeout(8500),
    })
    if (!res.ok) {
      throw Error('群管理服务暂不可用')
    }
    return res.json()
  }
  async upload(room: SavedRoom, input: unknown) {
    const data = sync.parse(input)
    const entries = room.directory.entries
    const names = namesFor(room)
    if (
      !this.enabled(room) ||
      data.room !== room.id ||
      entries.length !== data.members.length ||
      !entries.every(
        (e, i) =>
          e.device === data.members[i].device && names.get(e.device) === data.members[i].name
      )
    ) {
      throw Error('管理服务与本群身份不匹配')
    }
    // 管理服务将设备与首次入群名绑定。先验证界面昵称，再从签名名单取稳定名称。
    const members = data.members.map((member, i) => ({ ...member, name: entries[i].name }))
    z.strictObject({ ok: z.literal(true) }).parse(await this.send('sync', { ...data, members }))
    return true
  }
  async link(room: SavedRoom) {
    if (!this.enabled(room)) {
      throw Error('未启用群管理')
    }
    const response = await this.send('open', { room: room.id })
    const { ticket } = z
      .strictObject({ ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/) })
      .parse(response)
    return this.config!.base + '#' + ticket
  }
}
