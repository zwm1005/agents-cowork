import type { DisplayMessage } from './execution-types'
import type { RemoteState } from './remote-types'

const utf8 = new TextEncoder()
const from64 = (s: string) => Uint8Array.from(atob(s), (v) => v.charCodeAt(0))
function to64(v: Uint8Array) {
  let text = ''
  for (let i = 0; i < v.length; i += 4096) {
    text += String.fromCharCode(...v.subarray(i, i + 4096))
  }
  return btoa(text)
}
type Session = { account: string; now: number }
type Destination = { key: string; route: string }
export type Stage = {
  stage: 'new' | 'pending' | 'ready' | 'bound'
  code?: string
  seconds?: number
  count?: number
}
export type Project = {
  provider?: 'codex' | 'dsh'
  id: string
  name: string
  directoryHint: string
}
export type Thread = {
  provider?: 'codex' | 'dsh'
  id: string
  project: string
  title: string
  updated: number
  branch: string
}
export type Snapshot = {
  groups?: boolean
  posting?: boolean
  projects: Project[]
  threads: Thread[]
  partial: boolean
  control?: RemoteState
}
export type Turn = { id: string; messages: DisplayMessage[] }
export type Page = { turns: Turn[]; next: string | null }
type Identity = { keys: CryptoKeyPair; mac: string }

function read<T>(req: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(Error('storage'))
  })
}

// 身份按统一账号和 Mac 分开持久化，旧版账号键只用于迁移原 Mac。
async function devices() {
  const req = indexedDB.open('agents-cowork-identity-v1', 1)
  req.onupgradeneeded = () => req.result.createObjectStore('devices')
  return read(req)
}
async function stored(key: string): Promise<Identity | undefined> {
  const db = await devices()
  try {
    return await read(db.transaction('devices').objectStore('devices').get(key))
  } finally {
    db.close()
  }
}
async function identity(account: string, target: Destination, old?: Identity) {
  const key = account + ':' + target.route
  const db = await devices()
  try {
    const fresh =
      old?.mac === target.key
        ? old.keys
        : await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, [
            'deriveBits',
          ])
    const tx = db.transaction('devices', 'readwrite')
    const store = tx.objectStore('devices')
    const device: Identity = await read(store.get(key))
    if (device) {
      if (device.mac !== target.key) {
        throw Error('changed')
      }
      return device.keys
    }
    await read(store.add({ keys: fresh, mac: target.key }, key))
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(Error('storage'))
    })
    return fresh
  } finally {
    db.close()
  }
}
const pending = 'cowork.invitation.v2'
const selected = (account: string) => 'cowork.mac.v2.' + account
export function normalizeInvite(value: string) {
  return value.replace(/[\s-]/g, '')
}
export function validInvite(value: string) {
  return typeof value === 'string' && /^[0-9]{8}$/.test(value)
}
// 手机手输只接受 8 位数字。升级期间仍可扫描旧版 Mac 的完整邀请链接。
function validLinkCode(value: string) {
  return validInvite(value) || (typeof value === 'string' && /^[A-HJ-NP-Z2-9]{12}$/.test(value))
}
// 片段不会随 HTTP 请求传到服务器。统一登录回跳后仅在当前标签页继续。
export function captureInvite() {
  if (location.hash.startsWith('#pair=')) {
    const code = location.hash.slice(6)
    sessionStorage.setItem(pending, JSON.stringify({ code: validLinkCode(code) ? code : '' }))
  }
}
export function clearInvite() {
  sessionStorage.removeItem(pending)
}
async function publicKey(keys: CryptoKeyPair) {
  return to64(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)))
}
async function fetchJSON(path: string, data?: unknown) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 55000)
  try {
    const res = await fetch('./' + path, {
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'same-origin',
      ...(data
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data),
          }
        : {}),
    })
    if (res.status === 410) {
      throw Error('invitation')
    }
    if (res.status === 429) {
      throw Error('inviteLimit')
    }
    if (!res.ok) {
      throw Error(res.status === 401 ? 'login' : res.status === 409 ? 'invalid' : 'offline')
    }
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}
export const logout = () => fetchJSON('logout', {})
export async function openLink(input?: string) {
  if (!window.isSecureContext || !crypto.subtle || !window.indexedDB) {
    throw Error('storage')
  }
  if (input !== undefined) {
    const code = normalizeInvite(input)
    if (!validInvite(code)) {
      throw Error('invitation')
    }
    sessionStorage.setItem(pending, JSON.stringify({ code }))
  }
  const session: Session = await fetchJSON('session')
  const { account } = session
  const activeKey = selected(account)
  const active = localStorage.getItem(activeKey)
  const old = await stored(account)
  const queued: { code: string; account?: string; route?: string } | null = JSON.parse(
    sessionStorage.getItem(pending) || 'null'
  )
  let target: Destination
  let invite = ''
  if (queued) {
    if (!validLinkCode(queued.code) || (queued.account && queued.account !== account)) {
      clearInvite()
      throw Error('invitation')
    }
    invite = queued.code
    if (queued.route) {
      const record = await stored(account + ':' + queued.route)
      if (!record) {
        clearInvite()
        throw Error('invitation')
      }
      target = { route: queued.route, key: record.mac }
    } else {
      target = await fetchJSON('session', { invite })
    }
  } else if (active) {
    const record = await stored(account + ':' + active)
    if (!record) {
      return { account }
    }
    target = { route: active, key: record.mac }
  } else if (old && active === null) {
    try {
      target = await fetchJSON('session', { legacy: old.mac, phone: await publicKey(old.keys) })
    } catch (e) {
      if (e instanceof Error && e.message === 'invitation') {
        localStorage.setItem(activeKey, '')
        return { account }
      }
      throw e
    }
    if (old.mac !== target.key) {
      throw Error('changed')
    }
  } else {
    return { account }
  }
  if (!/^[a-f0-9]{64}$/.test(target.route)) {
    throw Error('invalid')
  }
  const pair = await identity(account, target, old)
  if (invite) {
    sessionStorage.setItem(pending, JSON.stringify({ account, code: invite, route: target.route }))
  }
  return { account, client: await connect(session, target, pair, invite) }
}

async function connect(session: Session, target: Destination, pair: CryptoKeyPair, invite: string) {
  const info = { ...session, ...target }
  const offset = info.now - Date.now()
  const key = await publicKey(pair)
  const label = Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(info.key))).slice(0, 3),
    (n) => n.toString(16).padStart(2, '0')
  )
    .join('')
    .toUpperCase()
  const activeKey = selected(info.account)
  function forget() {
    if (localStorage.getItem(activeKey) === target.route) {
      localStorage.setItem(activeKey, '')
    }
    clearInvite()
  }
  const mac = await crypto.subtle.importKey(
    'raw',
    from64(info.key),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  )
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: mac }, pair.privateKey, 256)
  const hk = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey'])
  const context = utf8.encode(['cowork/1', info.account, key, info.key].join('|'))
  const fingerprint = new Uint8Array(await crypto.subtle.digest('SHA-256', context))
  const device = Array.from(fingerprint.slice(-3), (byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase()
  const aes = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(32),
      info: context,
    },
    hk,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )

  async function call<T>(op: string, params: object = {}): Promise<T> {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const data = utf8.encode(
      JSON.stringify({
        ...params,
        invite: op === 'begin' ? invite || undefined : undefined,
        op,
        ts: Date.now() + offset,
      })
    )
    const box = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: utf8.encode('request') },
      aes,
      data
    )
    const res = await fetchJSON('api', {
      route: target.route,
      invite: invite || undefined,
      wire: { key, iv: to64(iv), box: to64(new Uint8Array(box)) },
    }).catch((e) => {
      if (e instanceof Error && e.message === 'invitation') {
        forget()
        throw Error(invite ? 'invitation' : 'unlinked')
      }
      throw e
    })
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: from64(res.iv), additionalData: utf8.encode('reply|' + to64(iv)) },
      aes,
      from64(res.box)
    )
    const result = JSON.parse(new TextDecoder().decode(plain))
    if (result.stage === 'bound' && (op === 'status' || op === 'confirm' || op === 'begin')) {
      if (invite || localStorage.getItem(activeKey) === null) {
        localStorage.setItem(activeKey, target.route)
      }
      invite = ''
      clearInvite()
    } else if (op === 'unlink' || (result.stage === 'new' && !invite)) {
      forget()
    }
    if (result.error) {
      throw Error(result.error)
    }
    if (
      result.stage &&
      [
        'history',
        'snapshot',
        'activity',
        'submit',
        'steer',
        'answer',
        'stop',
        'agents',
        'announce',
      ].includes(op)
    ) {
      throw Error('unlinked')
    }
    return result
  }
  return {
    account: info.account,
    preferenceKey: to64(fingerprint),
    device,
    label,
    invited: () => !!invite,
    call,
    now: () => Date.now() + offset,
  }
}
export type Client = Awaited<ReturnType<typeof connect>>
