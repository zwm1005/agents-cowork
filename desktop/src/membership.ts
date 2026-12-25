import {
  cleanID,
  groupAccess,
  groupMode,
  type GroupMode,
  type GroupKind,
  type SavedRoom,
  type Admission,
  type Directory,
} from './protocol'

const utf = (s: string) => new TextEncoder().encode(s)
const encode = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b)))
const decode = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0))
const ec = { name: 'ECDH', namedCurve: 'P-256' }
const signing = { name: 'ECDSA', namedCurve: 'P-256' }
const sha = { name: 'ECDSA', hash: 'SHA-256' }
const api = crypto.subtle
type Entry = Directory['entries'][number]
export async function keys(sign = false) {
  const key = (await api.generateKey(
    sign ? signing : ec,
    true,
    sign ? ['sign', 'verify'] : ['deriveBits']
  )) as CryptoKeyPair
  return {
    public: encode(await api.exportKey('raw', key.publicKey)),
    private: encode(await api.exportKey('pkcs8', key.privateKey)),
  }
}
type Core = Pick<Admission, 'project' | 'id' | 'signer' | 'seed'>
function payload(c: Core, entries: Entry[], policy?: Directory['policy']) {
  return utf(
    JSON.stringify([
      policy?.kind ? 'tandem-members-v3' : policy ? 'tandem-members-v2' : 'tandem-members-v1',
      c.id,
      c.project,
      c.signer,
      c.seed,
      entries.map((e) => [e.device, e.name, e.key]),
      ...(policy?.kind
        ? [policy.kind, policy.mode, policy.revision]
        : policy
          ? [policy.limit, policy.revision]
          : []),
    ])
  )
}
async function sign(
  core: Core,
  entries: Entry[],
  privateKey: string,
  policy?: Directory['policy']
): Promise<Directory> {
  const key = await api.importKey('pkcs8', decode(privateKey), signing, false, ['sign'])
  return {
    entries,
    ...(policy ? { policy } : {}),
    signature: encode(await api.sign(sha, key, payload(core, entries, policy))),
  }
}
export async function valid(core: Core, d: Directory) {
  const entries = d.entries
  if (
    (d.policy?.kind === 'personal' && entries.length !== 1) ||
    (d.policy?.kind === 'team' && !['read', 'off'].includes(d.policy.mode)) ||
    new Set(entries.map((e) => e.name.toLowerCase())).size !== entries.length ||
    new Set(entries.map((e) => e.device)).size !== entries.length ||
    new Set(entries.map((e) => e.key)).size !== entries.length
  ) {
    return false
  }
  const key = await api.importKey('raw', decode(core.signer), signing, false, ['verify'])
  return api.verify(sha, key, decode(d.signature), payload(core, entries, d.policy))
}
export async function createRoom(
  project: string,
  self: string,
  name: string,
  kind?: GroupKind
): Promise<SavedRoom> {
  const [admin, identity] = await Promise.all([keys(true), keys()])
  const core = { project, id: cleanID(), signer: admin.public, seed: cleanID() + cleanID() }
  const roster = await sign(
    core,
    [{ device: self, name, key: identity.public }],
    admin.private,
    kind === 'personal'
      ? { kind, mode: 'local', revision: 1 }
      : kind
        ? { kind, mode: 'read', revision: 1 }
        : undefined
  )
  return { ...core, self, ownerKey: admin.private, privateKey: identity.private, directory: roster }
}
export async function admit(room: SavedRoom, member: Entry): Promise<SavedRoom> {
  if (groupAccess(room.directory)?.kind === 'personal') {
    throw Error('个人群不能邀请成员')
  }
  const list = room.directory.entries
  if (
    !room.ownerKey ||
    room.self !== list[0].device ||
    list.length >= 8 ||
    list.some(
      (e) =>
        e.key === member.key ||
        e.device === member.device ||
        e.name.toLowerCase() === member.name.toLowerCase()
    )
  ) {
    throw Error('成员已存在或名额已满')
  }
  await api.importKey('raw', decode(member.key), ec, false, [])
  return {
    ...room,
    directory: await sign(room, [...list, member], room.ownerKey, room.directory.policy),
  }
}
// 成员只能追加。新策略不可降级，已有群也不能改成个人群。
export function directoryAdvances(before: Directory, after: Directory) {
  const prev = before.policy?.revision ?? 0
  const next = after.policy?.revision ?? 0
  const kind = groupAccess(before)?.kind
  const incoming = groupAccess(after)?.kind
  if (
    (kind && kind !== incoming) ||
    (incoming === 'personal' && (kind !== 'personal' || after.entries.length !== 1))
  ) {
    return false
  }
  return (
    (next > prev ||
      (next === prev &&
        JSON.stringify(before.policy) === JSON.stringify(after.policy) &&
        after.entries.length > before.entries.length)) &&
    before.entries.every(
      (m, i) =>
        m.device === after.entries[i]?.device &&
        m.name === after.entries[i].name &&
        m.key === after.entries[i].key
    )
  )
}
export async function setGroupMode(room: SavedRoom, mode: GroupMode) {
  if (!room.ownerKey || room.directory.entries[0].device !== room.self) {
    throw Error('仅群主能调整群权限')
  }
  groupMode.parse(mode)
  const revision = (room.directory.policy?.revision ?? 0) + 1
  let policy: Directory['policy']
  if (groupAccess(room.directory)?.kind === 'personal' && room.directory.entries.length === 1) {
    policy = { kind: 'personal', mode, revision }
  } else {
    if (mode === 'local') {
      throw Error('协作群不能开启本地模式')
    }
    policy = { kind: 'team', mode, revision }
  }
  return { ...room, directory: await sign(room, room.directory.entries, room.ownerKey, policy) }
}
export function welcome(r: SavedRoom): Admission {
  const { project, id, signer, seed, directory } = r
  return { project, id, signer, seed, directory }
}
export async function verifyLocal(r: SavedRoom) {
  const me = r.directory.entries.find((e) => e.device === r.self)
  if (
    !me ||
    !!r.ownerKey !== (r.directory.entries[0].device === r.self) ||
    !(await valid(r, r.directory))
  ) {
    throw Error('群身份校验失败')
  }
  const privateKey = await api.importKey('pkcs8', decode(r.privateKey), ec, true, ['deriveBits'])
  const jwk = await api.exportKey('jwk', privateKey)
  const pub = await api.exportKey('jwk', await api.importKey('raw', decode(me.key), ec, true, []))
  if (jwk.x !== pub.x || jwk.y !== pub.y) {
    throw Error('本机群密钥不匹配')
  }
  return privateKey
}
