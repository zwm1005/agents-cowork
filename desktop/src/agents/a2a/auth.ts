import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { ProxyChoice } from '../../proxy-address'
import type { Cipher } from '../../tasks/store'
import { trustedContext, type TrustedContext } from '../contracts'
import { cardAddress, discoverAgentCard, negotiateAgentCard, type DiscoveredAgent } from './card'
import { remoteProxy, remoteProxySchema, selectRoute, type ResolveProxy } from './proxy'
import { postBoundJson, readPublicCard } from './transport'

type Options = {
  db: DatabaseSync
  vault(): Cipher
  authorizeSettings(ctx: TrustedContext): boolean
  inboundDigests(): readonly string[]
  resolveProxy?: ResolveProxy
  now?: () => number
}
type Check = () => boolean | Promise<boolean>
type Preview = { discoveryRef: string; expires: number; discovery: DiscoveredAgent }
type Save = { discoveryRef: string; alias: string; replace?: BoundRemote; proxy?: ProxyChoice }
const revision = z.number().int().positive()
const label = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[^\p{C}]+$/u)
const identifier = z.string().min(1).max(1024)
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const binding = z
  .strictObject({
    agentRef: z.uuid(),
    endpointRevision: revision,
    credentialRevision: revision,
    grantRevision: revision,
    credentialRef: z.uuid().optional(),
    alias: label,
    proxy: remoteProxySchema.default({ mode: 'off' }),
    status: z.enum(['pending', 'verified', 'authRequired', 'changed', 'revoked']),
    discovery: z.strictObject({
      name: identifier,
      version: identifier,
      cardUrl: z.string().url(),
      endpoint: z.string().url(),
      tenant: identifier.optional(),
      protocolVersion: z.literal('1.0'),
      protocolBinding: z.literal('JSONRPC'),
      bearerScheme: identifier,
      cardDigest: hash,
      bindingDigest: hash,
      skills: z.array(z.strictObject({ id: identifier, name: identifier })).min(1),
    }),
  })
  .transform((value) => ({
    ...value,
    discovery: { ...value.discovery, tenant: value.discovery.tenant },
  }))
export type BoundRemote = z.infer<typeof binding>

// 只接受受信 SDK 生成的三种操作。拒绝传文件、推送配置、扩展、附加元数据或自定义头。
const envelope = { jsonrpc: z.literal('2.0'), id: z.union([identifier, z.number().int()]) }
const tenant = identifier.optional()
const rpc = z.discriminatedUnion('method', [
  z.strictObject({
    ...envelope,
    method: z.literal('SendMessage'),
    params: z.strictObject({
      tenant,
      message: z.strictObject({
        messageId: identifier,
        role: z.literal('ROLE_USER'),
        parts: z.tuple([
          z.strictObject({
            text: z.string().min(1).max(65536),
            mediaType: z.literal('text/plain').optional(),
          }),
        ]),
        taskId: identifier.optional(),
        contextId: identifier.optional(),
      }),
      configuration: z
        .strictObject({
          acceptedOutputModes: z.tuple([z.literal('text/plain')]).optional(),
          returnImmediately: z.boolean().optional(),
          historyLength: z.literal(0).optional(),
        })
        .optional(),
    }),
  }),
  z.strictObject({
    ...envelope,
    method: z.literal('GetTask'),
    params: z.strictObject({ tenant, id: identifier, historyLength: z.literal(0) }),
  }),
  z.strictObject({
    ...envelope,
    method: z.literal('CancelTask'),
    params: z.strictObject({ tenant, id: identifier }),
  }),
])

function validateRequest(remote: BoundRemote, input: RequestInfo | URL, init?: RequestInit) {
  try {
    const headers = new Headers(init?.headers)
    if (
      String(input) === remote.discovery.endpoint &&
      init?.method === 'POST' &&
      typeof init.body === 'string' &&
      init.body.length <= 262144 &&
      headers.get('A2A-Version') === '1.0' &&
      headers.get('Content-Type') === 'application/json' &&
      [...headers.keys()].every((name) => ['accept', 'a2a-version', 'content-type'].includes(name))
    ) {
      const body = rpc.parse(JSON.parse(init.body))
      if (body.params.tenant === remote.discovery.tenant) {
        return body
      }
    }
  } catch {
    // 不将请求正文、头或 SDK 的异常原文写入日志。
  }
  throw Error('远程请求不符合已确认的协议、接口或租户')
}

function denied(): never {
  throw Error('远程服务授权或绑定已变更')
}

// 主进程持有。登记与凭据分别密封，用同一行的修订号原子替换。读接口不返回凭据。
export function createRemoteAuth(options: Options) {
  const { db, now = Date.now } = options
  db.exec(
    'CREATE TABLE IF NOT EXISTS agent_a2a_auth_v1 (agentRef TEXT PRIMARY KEY, revision INTEGER NOT NULL, record BLOB NOT NULL, secret BLOB) STRICT'
  )
  const previews = new Map<string, Preview & { owner: string; proxy: ProxyChoice }>()
  const limits = new Map<string, { since: number; count: number }>()
  const trials = new Set<string>()
  function local(actor: TrustedContext) {
    const ctx = trustedContext.parse(actor)
    if (ctx.entry !== 'local' || options.authorizeSettings(ctx) !== true) {
      denied()
    }
    return JSON.stringify(ctx)
  }
  function seal(data: unknown) {
    try {
      return options.vault().seal(JSON.stringify(data))
    } catch {
      throw Error('本机密钥库不可用，未保存远程凭据')
    }
  }
  function read(agentRef: string): BoundRemote {
    const row = db
      .prepare('SELECT revision,record FROM agent_a2a_auth_v1 WHERE agentRef=?')
      .get(agentRef)
    try {
      if (row) {
        const text = options.vault().open(Buffer.from(row.record as Uint8Array))
        const result = binding.parse(JSON.parse(text))
        if (result.agentRef === agentRef && result.grantRevision === row.revision) {
          return result
        }
      }
    } catch {
      // 记录或密钥异常时不降级、不恢复旧授权。
    }
    throw Error('远程服务登记不可用')
  }
  function current(expected: BoundRemote) {
    const live = read(expected.agentRef)
    if (!isDeepStrictEqual(expected, live)) {
      denied()
    }
    return live
  }
  // 首次试运行使用隔离客户端。覆盖发出请求到轮询完成的整个过程，撤权仍随时可用。
  function idle(expected: BoundRemote) {
    const live = current(expected)
    if (trials.has(live.agentRef)) {
      throw Error('请先结束当前远程试运行')
    }
    return live
  }
  function checkToken(token: string) {
    if (typeof token !== 'string' || token.length > 8192 || !/^[a-zA-Z0-9._~+/-]+=*$/.test(token)) {
      throw Error('Bearer 凭据格式有误')
    }
    const digest = createHash('sha256').update(token).digest('hex')
    if (options.inboundDigests().some((entry) => entry === token || entry === digest)) {
      throw Error('不能复用本机入站凭据')
    }
  }
  function identity(remote: BoundRemote) {
    return [
      'a2a-outbound-v1',
      remote.agentRef,
      remote.credentialRef,
      remote.credentialRevision,
      remote.endpointRevision,
      remote.discovery.bindingDigest,
      // 兼容升级前仅有直连的旧密文。
      ...(remote.proxy.mode === 'off' ? [] : [remote.proxy]),
    ]
  }
  function openToken(remote: BoundRemote): string {
    const row = db
      .prepare('SELECT secret FROM agent_a2a_auth_v1 WHERE agentRef=? AND revision=?')
      .get(remote.agentRef, remote.grantRevision)
    try {
      if (remote.credentialRef && row?.secret) {
        const data = JSON.parse(options.vault().open(Buffer.from(row.secret as Uint8Array)))
        if (isDeepStrictEqual(data.identity, identity(remote))) {
          checkToken(data.token)
          return data.token
        }
      }
    } catch {
      // 密文错配或密钥库已锁定时禁止借用其他实例的凭据。
    }
    throw Error('远程凭据不可用')
  }
  function write(next: BoundRemote, token?: string) {
    const { agentRef, grantRevision } = next
    const record = seal(binding.parse(next))
    const secret = token ? seal({ identity: identity(next), token }) : null
    if (grantRevision === 1) {
      db.prepare('INSERT INTO agent_a2a_auth_v1 VALUES(?,?,?,?)').run(
        agentRef,
        grantRevision,
        record,
        secret
      )
    } else {
      const update =
        next.status === 'verified'
          ? db
              .prepare(
                'UPDATE agent_a2a_auth_v1 SET record=?,revision=? WHERE agentRef=? AND revision=?'
              )
              .run(record, grantRevision, agentRef, grantRevision - 1)
          : db
              .prepare(
                'UPDATE agent_a2a_auth_v1 SET record=?,revision=?,secret=? WHERE agentRef=? AND revision=?'
              )
              .run(record, grantRevision, secret, agentRef, grantRevision - 1)
      if (update.changes !== 1) {
        denied()
      }
    }
    return read(agentRef)
  }
  function freeze(expected: BoundRemote, status: 'changed' | 'revoked' | 'authRequired') {
    const old = current(expected)
    return write({
      ...old,
      status,
      credentialRef: undefined,
      grantRevision: old.grantRevision + 1,
      credentialRevision: old.credentialRevision + 1,
      endpointRevision: old.endpointRevision + Number(status === 'changed'),
    })
  }
  async function discover(
    actor: TrustedContext,
    address: string,
    signal?: AbortSignal,
    choice?: ProxyChoice
  ) {
    const owner = local(actor)
    const proxy = remoteProxy(choice)
    const source = cardAddress(address)
    const route = await selectRoute(proxy, source.origin, options.resolveProxy, signal)
    const discovery = await discoverAgentCard(source.href, signal, route)
    if (local(actor) !== owner) {
      denied()
    }
    for (const [key, value] of previews) {
      if (value.expires <= now()) {
        previews.delete(key)
      }
    }
    if (previews.size >= 64) {
      throw Error('待确认的服务卡片过多')
    }
    const preview = { discoveryRef: randomUUID(), discovery, expires: now() + 120_000 }
    previews.set(preview.discoveryRef, { ...structuredClone(preview), owner, proxy })
    return preview
  }
  async function save(
    actor: TrustedContext,
    request: Save,
    readToken: () => string,
    signal?: AbortSignal
  ) {
    const { discoveryRef, alias, replace, proxy: choice } = structuredClone(request)
    const proxy = remoteProxy(choice)
    const preview = previews.get(discoveryRef)
    if (
      !preview ||
      preview.owner !== local(actor) ||
      !isDeepStrictEqual(preview.proxy, proxy) ||
      preview.expires <= now() ||
      !label.safeParse(alias).success
    ) {
      denied()
    }
    previews.delete(discoveryRef)
    const source = cardAddress(preview.discovery.cardUrl)
    const route = await selectRoute(proxy, source.origin, options.resolveProxy, signal)
    const fresh = await discoverAgentCard(source.href, signal, route)
    if (
      local(actor) !== preview.owner ||
      preview.expires <= now() ||
      fresh.bindingDigest !== preview.discovery.bindingDigest
    ) {
      denied()
    }
    const old = replace && idle(replace)
    let token: string
    try {
      token = readToken()
    } catch {
      throw Error('未能读取新凭据')
    }
    checkToken(token)
    if (alias.includes(token)) {
      throw Error('请使用单独的凭据别名')
    }
    return write(
      {
        agentRef: old?.agentRef ?? randomUUID(),
        credentialRef: randomUUID(),
        endpointRevision:
          old &&
          old.discovery.bindingDigest === fresh.bindingDigest &&
          isDeepStrictEqual(old.proxy, proxy)
            ? old.endpointRevision
            : (old?.endpointRevision ?? 0) + 1,
        credentialRevision: (old?.credentialRevision ?? 0) + 1,
        grantRevision: (old?.grantRevision ?? 0) + 1,
        discovery: fresh,
        proxy,
        status: 'pending',
        alias,
      },
      token
    )
  }

  // 调用前重读公开卡片，网络失败只阻止本次请求。已确认发生变化的绑定须重新登记。
  async function recheck(remote: BoundRemote, signal?: AbortSignal, route?: string) {
    const source = remote.discovery.cardUrl
    const body = await readPublicCard(source, signal, route)
    try {
      if (
        negotiateAgentCard(source, JSON.parse(body)).bindingDigest ===
        remote.discovery.bindingDigest
      ) {
        return
      }
    } catch {
      // 失去兼容接口、认证方案或新增必需扩展也属于身份变化。
    }
    freeze(remote, 'changed')
    denied()
  }

  function requester(
    expected: BoundRemote,
    authorized: Check,
    trial?: { sent: boolean; accepted: boolean }
  ): typeof fetch {
    const remote = current(expected)
    if (remote.status !== (trial ? 'pending' : 'verified')) {
      denied()
    }
    async function validate(use?: (live: BoundRemote) => void) {
      const allowed = authorized()
      if ((typeof allowed === 'boolean' ? allowed : await allowed) !== true) {
        denied()
      }
      const live = current(remote)
      use?.(live)
    }
    return async (input, init) => {
      const rpc = validateRequest(remote, input, init)
      if (trial && rpc.method === 'SendMessage') {
        if (trial.sent || rpc.params.message.taskId || rpc.params.message.contextId) {
          denied()
        }
        trial.sent = true
      } else if (trial && !trial.accepted) {
        denied()
      }
      const signal = init?.signal ?? undefined
      await validate()
      const limit = limits.get(remote.agentRef)
      if (!limit || now() - limit.since >= 60000) {
        limits.set(remote.agentRef, { since: now(), count: 1 })
      } else if (++limit.count > 60) {
        throw Error('远程请求过于频繁，请稍后手动重试')
      }
      const origin = cardAddress(remote.discovery.cardUrl).origin
      const route = await selectRoute(remote.proxy, origin, options.resolveProxy, signal)
      await recheck(remote, signal, route)
      await validate()
      let bearer = ''
      const response = await postBoundJson(
        remote.discovery.endpoint,
        {
          body: JSON.stringify(rpc),
          // 末次授权、凭据读取和提交在同一个同步调用段内，避免给撤权留下异步间隙。
          authorize: (send) =>
            validate((live) => {
              bearer = openToken(live)
              send(bearer)
            }),
        },
        signal,
        route
      )
      await validate()
      if (response.status === 401 || response.status === 403) {
        freeze(remote, 'authRequired')
        return response
      }
      if (!response.ok) {
        return response
      }
      let data
      try {
        data = await response.json()
      } catch {
        throw Error('远程服务返回的 JSON 无效')
      }
      if (
        data?.jsonrpc !== '2.0' ||
        data.id !== rpc.id ||
        !!data.result === !!data.error ||
        (data.error && !Number.isInteger(data.error.code))
      ) {
        throw Error('远程响应与请求不匹配')
      }
      const payload = data.error
        ? { error: { code: data.error.code, message: '远程服务拒绝请求' } }
        : { result: data.result }
      if (!bearer || JSON.stringify(payload).includes(bearer)) {
        throw Error('远程响应包含敏感信息，已阻止显示')
      }
      if (trial && rpc.method === 'SendMessage' && data.result) {
        trial.accepted = true
      }
      await validate()
      return Response.json({ jsonrpc: '2.0', id: rpc.id, ...payload })
    }
  }
  return {
    discover,
    save,
    read,
    setProxy(actor: TrustedContext, remote: BoundRemote, choice: ProxyChoice) {
      local(actor)
      const old = idle(remote)
      const proxy = remoteProxy(choice)
      if (isDeepStrictEqual(proxy, old.proxy)) {
        return old
      }
      return write(
        {
          ...old,
          proxy,
          status: old.status === 'verified' ? 'pending' : old.status,
          grantRevision: old.grantRevision + 1,
          endpointRevision: old.endpointRevision + 1,
          credentialRevision: old.credentialRevision + 1,
        },
        old.credentialRef ? openToken(old) : undefined
      )
    },
    revoke(actor: TrustedContext, remote: BoundRemote) {
      local(actor)
      return freeze(remote, 'revoked')
    },
    async trial(
      actor: TrustedContext,
      pending: BoundRemote,
      authorized: Check,
      verify: (fetchImpl: typeof fetch) => Promise<boolean>
    ) {
      const owner = local(actor)
      const remote = idle(pending)
      const attempt = { sent: false, accepted: false }
      let open = true
      const valid = async () => open && local(actor) === owner && (await authorized())
      trials.add(remote.agentRef)
      try {
        const passed = await verify(requester(remote, valid, attempt))
        if (!passed || !attempt.accepted || !(await valid())) {
          denied()
        }
        return write({
          ...current(remote),
          grantRevision: remote.grantRevision + 1,
          status: 'verified',
        })
      } finally {
        open = false
        trials.delete(remote.agentRef)
      }
    },
    fetchFor(remote: BoundRemote, authorized: Check) {
      return requester(remote, authorized)
    },
  }
}
