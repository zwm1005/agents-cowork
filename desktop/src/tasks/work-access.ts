import { createHash, hkdfSync } from 'node:crypto'
import { verifyLocal } from '../membership'
import type { Directory, SavedRoom } from '../protocol'

type Entry = Directory['entries'][number]

export function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

// 双方用已有的群内设备密钥独立算出凭据。用途与点对点连接隔离，改昵称或追加成员不换凭据。
async function credential(room: SavedRoom, key: CryptoKey, member: Entry) {
  const owner = room.directory.entries[0]
  const peer = room.self === owner.device ? member : owner
  const publicKey = await crypto.subtle.importKey(
    'raw',
    Buffer.from(peer.key, 'base64'),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  )
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, key, 256)
  const info = JSON.stringify([
    'cowork-task-access-v1',
    room.id,
    room.project,
    room.signer,
    owner.device,
    owner.key,
    member.device,
    member.key,
  ])
  const bytes = hkdfSync('sha256', Buffer.from(shared), Buffer.from(room.seed, 'hex'), info, 32)
  return Buffer.from(bytes).toString('base64url')
}

export async function memberCredential(room: SavedRoom) {
  const key = await verifyLocal(room)
  const me = room.directory.entries.slice(1).find((entry) => entry.device === room.self)
  if (!me) {
    throw Error('群成员身份不匹配')
  }
  return credential(room, key, me)
}

export async function taskMembers(room: SavedRoom) {
  if (!room.ownerKey) {
    throw Error('仅群主可同步成员')
  }
  const key = await verifyLocal(room)
  return Promise.all(
    room.directory.entries.map(async (entry, i) => ({
      device: entry.device,
      name: entry.name,
      digest: i === 0 ? null : digest(await credential(room, key, entry)),
    }))
  )
}
