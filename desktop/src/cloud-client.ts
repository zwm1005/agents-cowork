import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { z } from 'zod'
import type { CloudBridge, CloudStatus, SignalRequest } from './cloud-types'
import { browserLogin } from './cloud-login'

type Vault = {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}
type Options = {
  origin: string
  directory: string
  vault: Vault
  enabled: () => boolean
  open: (url: string) => Promise<void>
  local: boolean
}

const id = z.string().min(1).max(128)
const token = z.string().min(1).max(2048)
const seconds = z.number().nonnegative()
const status = z.object({
  kind: z.enum(['guest', 'account']),
  userId: id,
  deviceId: id,
  usedBytes: z.number().nonnegative(),
  limitBytes: z.number().nonnegative(),
  relayEnabled: z.boolean(),
  expiresAt: seconds.nullable(),
})
const session = z.object({ accessToken: token, refreshToken: token, expiresAt: seconds, status })
const state = z.object({
  installation: z.string().regex(/^[a-f0-9]{64}$/),
  session: session.optional(),
})
const config = z.object({
  authorizationEndpoint: z.string().nullable(),
  clientId: id.nullable(),
  broker: z.string(),
  stun: z.string().regex(/^stuns?:[a-zA-Z0-9.-]+(:\d{1,5})?$/),
})
const request = z.strictObject({
  topic: z.string().regex(/^tandem\/v1\/[a-f0-9]{40}\/(host|join)$/),
  kind: z.enum(['invite', 'discover', 'link']),
})
const ticket = z.object({ username: token, password: token, expiresAt: seconds })
const credential = z.object({
  username: token,
  credential: token,
  expiresAt: seconds,
  urls: z
    .array(z.string().regex(/^turns?:[a-zA-Z0-9.-]+(:\d{1,5})?(\?transport=(udp|tcp))?$/))
    .min(1)
    .max(8),
})

class CloudError extends Error {
  constructor(
    readonly http: number,
    readonly code: string
  ) {
    super(
      code === 'ACCOUNT_MISMATCH'
        ? '请使用本机资料绑定的原账号登录，其他账号请使用独立的系统用户。'
        : http === 429
          ? '官方服务请求频繁，请稍后重试'
          : http === 401 || http === 403
            ? '官方服务授权已失效或受限，请检查账号或登录'
            : '官方服务暂不可用，请检查网络后重试'
    )
  }
}
const now = () => Date.now() / 1000
function allowed(input: string, ws: boolean, local: boolean) {
  const u = new URL(input)
  const remote = u.protocol === (ws ? 'wss:' : 'https:')
  const loopback = local && u.hostname === '127.0.0.1' && u.protocol === (ws ? 'ws:' : 'http:')
  if ((!remote && !loopback) || u.username || u.password || u.hash || u.search) {
    throw Error('云服务地址无效')
  }
  return u
}

export class CloudClient implements CloudBridge {
  private readonly file: string
  private readonly origin: string
  private profile?: z.infer<typeof state>
  private owner?: string
  private expired = false
  private memoryOnly = false
  private configPromise?: Promise<z.infer<typeof config>>
  private serial = Promise.resolve()
  private pendingLogin?: AbortController
  private epoch = 0
  private acquiring?: Promise<Awaited<ReturnType<CloudBridge['turn']>>>

  constructor(private opt: Options) {
    this.origin = opt.origin
    if (this.origin) {
      const u = allowed(this.origin, false, opt.local)
      if (u.pathname !== '/') {
        throw Error('官方服务只接受站点根地址')
      }
      this.origin = u.origin
    }
    this.file = join(opt.directory, 'cloud-session.json')
  }

  private requireOfficial(epoch = this.epoch) {
    if (!this.origin || !this.opt.enabled() || this.epoch !== epoch) {
      throw Error('官方服务未启用或已切换')
    }
  }

  private read() {
    this.requireOfficial()
    if (this.profile) {
      return this.profile
    }
    if (existsSync(this.file)) {
      const disk = z
        .object({
          origin: z.string(),
          owner: id.optional(),
          sealed: z.string(),
        })
        .parse(JSON.parse(readFileSync(this.file, 'utf8')))
      if (disk.origin !== this.origin) {
        throw Error('云服务地址已变更，请使用独立的本机资料目录')
      }
      this.owner = disk.owner
      if (disk.sealed) {
        try {
          const clear = this.opt.vault.decryptString(Buffer.from(disk.sealed, 'base64'))
          this.profile = state.parse(JSON.parse(clear))
          return this.profile
        } catch {
          throw Error('无法打开系统安全存储，已保留原凭据。请解锁后重试')
        }
      }
    }
    this.profile = { installation: randomBytes(32).toString('hex') }
    return this.profile
  }

  private save() {
    if (!this.profile) {
      return
    }
    let sealed = ''
    if (this.opt.vault.isEncryptionAvailable()) {
      sealed = this.opt.vault.encryptString(JSON.stringify(this.profile)).toString('base64')
    }
    this.memoryOnly = !sealed
    const temp = this.file + '.' + randomBytes(8).toString('hex')
    writeFileSync(temp, JSON.stringify({ origin: this.origin, owner: this.owner, sealed }), {
      mode: 0o600,
      flag: 'wx',
    })
    renameSync(temp, this.file)
  }

  private async api(path: string, data?: unknown, bearer?: string) {
    const epoch = this.epoch
    this.requireOfficial(epoch)
    try {
      const res = await fetch(this.origin + '/v1/' + path, {
        method: data === undefined ? 'GET' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}),
        },
        body: data === undefined ? undefined : JSON.stringify(data),
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(6500),
      })
      const json = (await res.json().catch(() => ({}))) as { error?: string }
      this.requireOfficial(epoch)
      if (!res.ok) {
        throw new CloudError(res.status, json.error || '')
      }
      return json
    } catch (e) {
      if (e instanceof CloudError) {
        throw e
      }
      throw Error('无法连接官方服务，请稍后重试或使用自建服务')
    }
  }

  private endpoints() {
    this.requireOfficial()
    this.configPromise ??= this.api('config')
      .then((raw) => {
        const info = config.parse(raw)
        allowed(info.broker, true, this.opt.local)
        if (info.authorizationEndpoint) {
          allowed(info.authorizationEndpoint, false, this.opt.local)
        }
        return info
      })
      .catch((e) => {
        this.configPromise = undefined
        throw e
      })
    return this.configPromise
  }

  private enqueue<T>(work: () => Promise<T>) {
    const epoch = this.epoch
    const operation = this.serial.then(() => {
      this.requireOfficial(epoch)
      return work()
    })
    this.serial = operation.then(
      () => {},
      () => {}
    )
    return operation
  }

  private remember(raw: unknown) {
    const result = session.parse(raw)
    if (this.owner && (result.status.kind !== 'account' || this.owner !== result.status.userId)) {
      throw new CloudError(409, 'ACCOUNT_MISMATCH')
    }
    if (result.status.kind === 'account') {
      this.owner = result.status.userId
    }
    this.read().session = result
    this.expired = false
    this.save()
    return result.accessToken
  }

  private access(rejected?: string) {
    return this.enqueue(async () => {
      const p = this.read()
      if (this.expired || (!p.session && this.owner)) {
        throw new CloudError(401, 'SESSION_EXPIRED')
      }
      if (!p.session) {
        this.save()
        return this.remember(await this.api('guest', { installation: p.installation }))
      }
      if (p.session.expiresAt > now() + 20 && rejected !== p.session.accessToken) {
        return p.session.accessToken
      }
      try {
        return this.remember(await this.api('refresh', { refreshToken: p.session.refreshToken }))
      } catch (e) {
        // 仅在服务端确认长期访客自然过期时，用原安装标识续接，保留设备额度。
        if (
          e instanceof CloudError &&
          e.http === 401 &&
          e.code === 'GUEST_REFRESH_EXPIRED' &&
          !this.owner &&
          p.session.status.kind === 'guest' &&
          p.session.status.expiresAt === null
        ) {
          return this.remember(await this.api('guest', { installation: p.installation }))
        }
        if (e instanceof CloudError && [401, 403].includes(e.http)) {
          this.expired = true
        }
        throw e
      }
    })
  }

  private async authenticated(path: string, data?: unknown) {
    const token = await this.access()
    try {
      return await this.api(path, data, token)
    } catch (e) {
      if (
        e instanceof CloudError &&
        ['GUEST_EXPIRED', 'DISABLED', 'DEVICE_REVOKED'].includes(e.code)
      ) {
        this.expired = true
      }
      if (!(e instanceof CloudError) || e.http !== 401) {
        throw e
      }
      return this.api(path, data, await this.access(token))
    }
  }

  async status(refresh = false): Promise<CloudStatus> {
    const base: CloudStatus = { configured: !!this.origin, kind: 'none' }
    if (!this.origin || !this.opt.enabled()) {
      return base
    }
    const p = this.read()
    if (refresh) {
      try {
        await this.endpoints()
        if (p.session && !this.expired) {
          const current = status.parse(await this.authenticated('me'))
          if (p.session.status.userId === current.userId) {
            p.session.status = current
            this.save()
          }
        }
      } catch {
        // 离线时保留最后的用量快照，不破坏已建立的连接。
      }
    }
    const available = this.configPromise
      ? await this.configPromise.then(
          (c) => !!c.authorizationEndpoint && !!c.clientId,
          () => undefined
        )
      : undefined
    const snap = p.session?.status
    const expired =
      this.expired || (!snap && !!this.owner) || !!(snap?.expiresAt && snap.expiresAt <= now())
    return {
      ...base,
      ...snap,
      relayEnabled: expired ? false : snap?.relayEnabled,
      kind: expired ? 'expired' : (snap?.kind ?? 'none'),
      loginAvailable: available,
      memoryOnly: this.memoryOnly,
    }
  }

  async signal(input: SignalRequest) {
    const parameters = request.parse(input)
    const [info, raw] = await Promise.all([
      this.endpoints(),
      this.authenticated('signal', parameters),
    ])
    return { broker: info.broker, stun: info.stun, ...ticket.parse(raw) }
  }

  async turn() {
    this.requireOfficial()
    // 仅合并同时发起的请求。服务端会在复用临时凭据前重新核对额度与撤销状态。
    if (!this.acquiring) {
      const pending = this.fetchTurn().finally(() => {
        if (this.acquiring === pending) {
          this.acquiring = undefined
        }
      })
      this.acquiring = pending
    }
    return this.acquiring
  }

  private async fetchTurn() {
    const epoch = this.epoch
    try {
      const [info, raw] = await Promise.all([this.endpoints(), this.authenticated('turn', {})])
      this.requireOfficial(epoch)
      return { stun: info.stun, ...credential.parse(raw) }
    } catch (e) {
      if (e instanceof CloudError && [402, 403, 409, 429, 503].includes(e.http)) {
        return null
      }
      throw e
    }
  }

  async login() {
    this.requireOfficial()
    if (this.pendingLogin) {
      throw Error('已有登录请求，请在浏览器完成')
    }
    const cancel = (this.pendingLogin = new AbortController())
    const epoch = this.epoch
    const timeout = setTimeout(() => cancel.abort(), 180000)
    try {
      const cfg = await this.endpoints()
      if (!cfg.authorizationEndpoint || !cfg.clientId) {
        throw Error('此服务尚未开放账号登录')
      }
      const p = this.read()
      const auth = await browserLogin(
        cfg.authorizationEndpoint,
        cfg.clientId,
        this.opt.open,
        cancel.signal
      )
      this.requireOfficial(epoch)
      await this.enqueue(async () => {
        const previous = p.session
        const guest =
          previous?.status.kind === 'guest' &&
          previous.expiresAt > now() + 10 &&
          (!previous.status.expiresAt || previous.status.expiresAt > now() + 10)
            ? previous.accessToken
            : undefined
        const result = await this.api(
          'login',
          { ...auth, installation: p.installation, expectedUserId: this.owner },
          guest
        )
        this.remember(result)
        this.clearTemporary()
      })
      return this.status()
    } finally {
      clearTimeout(timeout)
      this.pendingLogin = undefined
    }
  }

  private clearTemporary() {
    this.epoch++
    this.acquiring = undefined
    this.configPromise = undefined
  }

  suspend() {
    this.pendingLogin?.abort()
    this.clearTemporary()
  }

  async logout() {
    this.requireOfficial()
    if (this.read().session && !this.expired) {
      try {
        await this.authenticated('logout', {})
      } catch (e) {
        if (!this.expired) {
          throw e
        }
      }
    }
    await this.enqueue(async () => {
      const p = this.read()
      this.suspend()
      p.session = undefined
      this.save()
    })
    return this.status()
  }
}
