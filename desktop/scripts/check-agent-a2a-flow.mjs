import { randomBytes, randomUUID } from 'node:crypto'
import { fstatSync, readSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { createRemoteAuth } from '../src/agents/a2a/auth'
import { A2ATextClient } from '../src/agents/a2a/client'
import { checkedHttpsUrl } from '../src/agents/a2a/transport'
import { createA2ADriver } from '../src/agents/adapters/a2a'
import { RunJournal, digest, ownerKey } from '../src/agents/journal'
import { UnifiedAgentService } from '../src/agents/service'

const prompts = {
  deny: '仅验证拒绝，不应发送',
  retired: '直接 12 32',
  direct: '直接 12 30',
  async: '异步 12 31',
  ask: '20 加多少',
  supplement: '22',
  cancel: '20 加多少',
}
const token = z
  .string()
  .min(16)
  .max(8192)
  .regex(/^[a-zA-Z0-9._~+/-]+=*$/)
const fields = z.strictObject({
  cardUrl: z.string(),
  endpoint: z.string(),
  tenant: z.string().min(1).max(1024).nullable(),
  token,
  retiredToken: token.optional(),
  allowOnce: z.array(z.string()),
})
function ensure(condition) {
  if (!condition) {
    throw Error('未满足验收条件')
  }
}

function config() {
  ensure(process.argv.length === 3 && process.argv[2] === '--run')
  ensure(
    !process.env.NODE_DEBUG &&
      !process.env.NODE_DEBUG_NATIVE &&
      !process.env.NODE_OPTIONS &&
      process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0' &&
      !process.execArgv.some((arg) => /inspect|trace-tls|tls-keylog/.test(arg))
  )
  const fd = fstatSync(0)
  ensure(
    fd.isFile() &&
      fd.uid === process.getuid?.() &&
      fd.nlink === 1 &&
      !(fd.mode & 0o077) &&
      fd.size > 0 &&
      fd.size <= 32768
  )
  const buf = Buffer.alloc(fd.size)
  ensure(readSync(0, buf, 0, buf.length, 0) === buf.length)
  const value = fields.parse(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(buf)))
  buf.fill(0)
  const { endpoint, cardUrl, allowOnce, retiredToken, token } = value
  const url = checkedHttpsUrl(cardUrl)
  const target = checkedHttpsUrl(endpoint)
  ensure(
    url.origin === target.origin &&
      url.href === cardUrl &&
      target.href === endpoint &&
      url.pathname !== '/' &&
      target.pathname !== url.pathname
  )
  for (const key of [token, retiredToken].filter(Boolean)) {
    ensure(!cardUrl.includes(key) && !endpoint.includes(key))
  }
  ensure(token !== retiredToken)
  const prefix = retiredToken ? ['retired'] : []
  ensure(
    isDeepStrictEqual(allowOnce, [...prefix, 'direct']) ||
      isDeepStrictEqual(allowOnce, [...prefix, 'direct', 'async', 'ask', 'supplement', 'cancel'])
  )
  return value
}

// 绑定库和任务库只在本次内存中存在。SQLite 仅持随机句柄，不接触桌面账户或系统钥匙串。
function memoryVault() {
  const values = new Map()
  return () => ({
    seal(value) {
      const handle = randomBytes(32)
      values.set(handle.toString('hex'), value)
      return handle
    },
    open(handle) {
      const value = values.get(handle.toString('hex'))
      ensure(value !== undefined)
      return value
    },
  })
}

function log(step, state, methods = []) {
  console.log(JSON.stringify({ step, state, methods }))
}

export async function check() {
  let step = 'input'
  let methods = []
  let db
  try {
    const plan = config()
    const { cardUrl, endpoint, tenant, allowOnce } = plan
    const owner = { entry: 'local', principal: 'test', scopeId: 'a2a', grantRevision: 1 }
    db = new DatabaseSync(':memory:')
    const vault = memoryVault()
    const auth = createRemoteAuth({
      db,
      vault,
      authorizeSettings: (ctx) => isDeepStrictEqual(ctx, owner),
      inboundDigests: () => [],
    })
    const deadline = AbortSignal.timeout(120_000)
    let remote
    async function bind(secret) {
      step = 'discovery'
      methods = []
      const preview = await auth.discover(owner, cardUrl, deadline)
      const card = preview.discovery
      ensure(
        card.endpoint === endpoint && card.cardUrl === cardUrl && (card.tenant ?? null) === tenant
      )
      if (remote) {
        ensure(remote.discovery.bindingDigest === card.bindingDigest)
      }
      step = 'binding'
      remote = await auth.save(
        owner,
        {
          discoveryRef: preview.discoveryRef,
          alias: 'test-only',
          replace: remote,
        },
        () => secret,
        deadline
      )
      ensure(remote.status === 'pending')
      log(step, 'pending')
    }
    await bind(plan.retiredToken ?? plan.token)
    let open = true
    let trial
    let firstKind
    let allowed = false
    let cancelled = false
    const authorized = () => open && !deadline.aborted
    const features = ['start', 'remoteText', 'cancel', 'outboundConfirm', 'taskQuery', 'supplement']
    function access() {
      const { agentRef, credentialRevision, endpointRevision, discovery } = remote
      return {
        mode: 'remoteText',
        agent: { agentRef, kind: 'a2a', label: 'test-only', features },
        allowed: features,
        destination: endpoint,
        identity: digest([agentRef, credentialRevision, endpointRevision, discovery.bindingDigest]),
      }
    }
    function scope() {
      return { agentRef: remote.agentRef, identity: access().identity, ownerKey: ownerKey(owner) }
    }
    const client = new A2ATextClient({
      db,
      vault,
      connect(current) {
        ensure(authorized() && isDeepStrictEqual(current, scope()))
        const fetchImpl = trial ?? auth.fetchFor(remote, authorized)
        return {
          ...remote,
          async fetchImpl(url, init) {
            ensure(authorized() && String(url) === endpoint)
            const rpc = JSON.parse(init.body)
            const method = rpc.method
            ensure(['SendMessage', 'GetTask', 'CancelTask'].includes(method))
            if (method === 'SendMessage') {
              ensure(
                allowed && !methods.length && rpc.params.message.parts[0].text === prompts[step]
              )
              allowed = false
            } else if (method === 'CancelTask') {
              ensure(step === 'cancel' && !cancelled)
              cancelled = true
            } else {
              ensure(step === 'async' || (step === 'cancel' && cancelled))
            }
            methods.push(method)
            const response = await fetchImpl(url, init)
            if (method === 'SendMessage') {
              const result = response.ok ? (await response.clone().json()).result : undefined
              firstKind = result?.message ? 'message' : result?.task ? 'task' : response.status
            }
            return response
          },
        }
      },
    })
    const driver = createA2ADriver(client, { maxPolls: 5 })
    const service = new UnifiedAgentService({
      journal: new RunJournal(db),
      authorize: async (ctx) => (authorized() && isDeepStrictEqual(ctx, owner) ? [access()] : []),
      validateRefs: async (_, req) =>
        client.canContinue(scope(), req.continuationRef, digest([ownerKey(owner), req.requestId])),
      drivers: {},
      approvalMs: 5000,
      async remote(input) {
        const invoke = () => driver({ ...input, signal: AbortSignal.any([input.signal, deadline]) })
        if (remote.status === 'verified') {
          return invoke()
        }
        let result
        try {
          remote = await auth.trial(owner, remote, authorized, async (fetchImpl) => {
            trial = fetchImpl
            result = await invoke()
            return result.state === 'completed'
          })
        } catch {
          // 冻结的凭据修订号已变化。先按本次获批的身份收完事件，再显式重绑。
          ensure(
            auth.read(remote.agentRef).status === 'authRequired' && result?.state === 'authRequired'
          )
        } finally {
          trial = undefined
        }
        return result
      },
    })
    function request(name, continuationRef) {
      return {
        target: 'remoteText',
        agentRef: remote.agentRef,
        requestId: randomUUID(),
        text: prompts[name],
        continuationRef,
      }
    }
    async function send(name, expected, answer, continuationRef) {
      step = name
      methods = []
      firstKind = undefined
      allowed = false
      const req = request(name, continuationRef)
      const { runId } = await service.run(owner, req)
      let decided = false
      let final
      for await (const event of service.events(owner, runId, 0)) {
        if (event.kind === 'approval') {
          ensure(
            !decided &&
              event.action === 'outboundText' &&
              !methods.length &&
              event.destination === endpoint &&
              event.text === req.text
          )
          decided = true
          if (name !== 'deny') {
            ensure(allowOnce.shift() === name)
            allowed = true
          }
          await service.decide(owner, runId, event.approvalId, allowed ? 'allowOnce' : 'deny')
        }
        final = event
      }
      ensure(decided && final?.state === expected && !allowed)
      if (answer !== undefined) {
        ensure(final.kind === 'result' && final.text === answer)
      }
      if (name === 'deny') {
        ensure(!methods.length)
      } else if (name === 'retired') {
        remote = auth.read(remote.agentRef)
        ensure([401, 403].includes(firstKind) && remote.status === 'authRequired')
      } else {
        ensure(remote.status === 'verified')
        ensure(name === 'direct' ? firstKind === 'message' : firstKind === 'task')
        ensure(name === 'async' ? methods.includes('GetTask') : methods.length === 1)
      }
      log(step, expected, methods)
      return runId
    }
    await send('deny', 'rejected')
    if (plan.retiredToken) {
      await send('retired', 'authRequired')
      await bind(plan.token)
    }
    await send('direct', 'completed', '42')
    if (allowOnce.length) {
      await send('async', 'completed', '43')
      const ask = await send('ask', 'inputRequired', '请补充第二个数')
      const ref = client.status(scope(), ask).continuationRef
      ensure(ref)
      await send('supplement', 'completed', '42', ref)
      ensure(!client.canContinue(scope(), ref, digest([randomUUID()])))
      const id = await send('cancel', 'inputRequired', '请补充第二个数')
      methods = []
      const result = await client.cancel(scope(), id, deadline)
      ensure(cancelled && result.state === 'cancelled')
      log(step, 'cancelled', methods)
    }
    ensure(allowOnce.length === 0)
    open = false
    step = 'outbound-off'
    methods = []
    const blocked = await service.run(owner, request('direct')).then(
      () => false,
      () => true
    )
    ensure(blocked && methods.length === 0)
    log(step, 'rejected')
    log('check', 'passed')
  } catch {
    log(step, 'failed', methods)
    process.exitCode = 1
  } finally {
    db?.close()
  }
}
