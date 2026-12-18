import { z } from 'zod'
import { configSchema, defaults, usesTeamRelay, type Network } from './protocol'

type Storage = {
  isEncryptionAvailable(): boolean
  decryptString(data: Buffer): string
}

// 磁盘里只保存账号和密文，密码只存在本次连接的内存配置中。
// 旧版本遇到一次钥匙串拒绝后可能留下没有账号的密文，不能再把它单独解出。
const savedNetwork = z.object({
  ...configSchema.shape,
  username: configSchema.shape.username.catch(''),
})

export function restoreNetwork(
  input: { net?: Partial<Network>; encrypted?: unknown },
  storage: Storage
) {
  const saved = savedNetwork.safeParse({ ...defaults, ...input.net, password: '' })
  if (!saved.success) {
    throw Error('无法读取已保存的连接地址或中继模式。请保留本机数据，联系管理员检查连接配置。')
  }
  const disk = saved.data
  const sealed = typeof input.encrypted === 'string' ? input.encrypted : ''
  const encrypted = disk.username ? sealed : ''
  if (encrypted) {
    try {
      if (storage.isEncryptionAvailable()) {
        const password = storage.decryptString(Buffer.from(encrypted, 'base64'))
        const restored = configSchema.safeParse({ ...disk, password })
        if (password && restored.success) {
          return { net: restored.data, disk, encrypted }
        }
      }
    } catch {
      // 拒绝或暂时无法解密时保留完整账号和密文，下一次启动仍可恢复。
    }
  }
  const net = { ...disk, username: '', password: '' }
  const missing = !!(disk.username || sealed)
  if (!encrypted) {
    disk.username = ''
  }
  // 保留用户指定的服务器和仅中继限制。自定义地址缺少凭据时不能改走直连。
  const warning =
    missing && !usesTeamRelay(net)
      ? '自定义中继凭据暂不可用。请重启后允许读取，或在连接配置里重新填写账号和密码。'
      : undefined
  return { net, disk, encrypted, warning }
}
