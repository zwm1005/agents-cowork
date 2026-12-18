import { cleanID, type SavedRoom, type Admission, type Directory } from './protocol'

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
function payload(c: Core, entries: Entry[]) {
  return utf(
    JSON.stringify([
      'tandem-members-v1',
      c.id,
      c.project,
      c.signer,
      c.seed,
      entries.map((e) => [e.device, e.name, e.key]),
    ])
  )
}
async function sign(core: Core, entries: Entry[], privateKey: string): Promise<Directory> {
  const key = await api.importKey('pkcs8', decode(privateKey), signing, false, ['sign'])
  return { entries, signature: encode(await api.sign(sha, key, payload(core, entries))) }
}
export async function valid(core: Core, d: Directory) {
  const entries = d.entries
  if (
    new Set(entries.map((e) => e.name.toLowerCase())).size !== entries.length ||
    new Set(entries.map((e) => e.device)).size !== entries.length ||
    new Set(entries.map((e) => e.key)).size !== entries.length
  ) {
    return false
  }
  const key = await api.importKey('raw', decode(core.signer), signing, false, ['verify'])
  return api.verify(sha, key, decode(d.signature), payload(core, entries))
}
export async function createRoom(project: string, self: string, name: string): Promise<SavedRoom> {
  const [admin, identity] = await Promise.all([keys(true), keys()])
  const core = { project, id: cleanID(), signer: admin.public, seed: cleanID() + cleanID() }
  const roster = await sign(core, [{ device: self, name, key: identity.public }], admin.private)
  return { ...core, self, ownerKey: admin.private, privateKey: identity.private, directory: roster }
}
export async function admit(room: SavedRoom, member: Entry): Promise<SavedRoom> {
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
  return { ...room, directory: await sign(room, [...list, member], room.ownerKey) }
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
