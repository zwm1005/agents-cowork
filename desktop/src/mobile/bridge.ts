import { createServer, type Server } from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  verify,
  X509Certificate,
} from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { AccessLost, MissingThread, type Catalog, type Scope } from './catalog'

const secret = () => randomBytes(32).toString('hex')
const ref = z.string().regex(/^[a-f0-9]{64}$/)
const signed = z.strictObject({ data: z.string().max(2048), signature: z.string().max(128) })
const base = { nonce: ref, pin: ref }
const paired = { ...base, grant: z.uuid() }
const request = z.discriminatedUnion('op', [
  z.strictObject({ ...base, op: z.literal('pair'), invite: ref, key: z.string().max(180) }),
  z.strictObject({ ...paired, op: z.literal('snapshot') }),
  z.strictObject({
    ...paired,
    op: z.literal('history'),
    project: ref,
    thread: ref,
    cursor: ref.optional(),
  }),
  z.strictObject({ ...paired, op: z.literal('unlink') }),
])
export type Certificate = { key: string; cert: string }
export type Grant = { id: string; key: string; salt: string; scope: Scope }
export type Saved = { identity: Certificate; host: string; port: number; grant: Grant }
export function addresses() {
  const all = Object.entries(networkInterfaces()).flatMap(([name, rows]) =>
    (rows ?? [])
      .filter(
        (row) =>
          row.family === 'IPv4' &&
          !row.internal &&
          /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
            row.address
          )
      )
      .map((row) => ({ name, host: row.address }))
  )
  return [...all, { name: '仅本机模拟器', host: '127.0.0.1' }]
}

export async function certificate(): Promise<Certificate> {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-phone-'))
  try {
    const key = join(dir, 'key.pem')
    const cert = join(dir, 'cert.pem')
    await promisify(execFile)(
      '/usr/bin/openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-sha256',
        '-days',
        '365',
        '-subj',
        '/CN=cowork.local',
        '-keyout',
        key,
        '-out',
        cert,
      ],
      { timeout: 15000 }
    )
    return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function shortCode(invite: string, key: string) {
  return createHash('sha256')
    .update(invite + ':' + key)
    .digest('hex')
    .slice(0, 6)
    .toUpperCase()
}

function signatureOK(key: string, data: string, signature: string) {
  const pub = createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' })
  return (
    pub.asymmetricKeyType === 'ec' &&
    pub.asymmetricKeyDetails?.namedCurve === 'prime256v1' &&
    verify('sha256', Buffer.from(data), pub, Buffer.from(signature, 'base64'))
  )
}

type Hooks = {
  confirm: (code: string) => Promise<boolean>
  changed: (state: Saved | null) => void
}

// One explicit LAN interface, one authorized iPhone. No group, relay or arbitrary RPC routes.
export class MobileBridge {
  private server?: Server
  private sockets = new Set<Duplex>()
  private challenges = new Map<string, number>()
  private cursors = new Map<string, { thread: string; cursor: string }>()
  private invitation?: { value: string; expires: number; scope: Scope }
  private saved?: Saved
  private pin: string
  private active = false
  private port = 0
  private host = ''
  private closed = false

  constructor(
    private catalog: Catalog,
    private identity: Certificate,
    private hooks: Hooks
  ) {
    this.pin = createHash('sha256').update(new X509Certificate(identity.cert).raw).digest('hex')
  }

  async start(host: string, port = 0, resume?: Grant) {
    if (this.server || this.closed || !addresses().some((a) => a.host === host)) {
      throw Error('请选择本机可用的局域网地址')
    }
    const server = (this.server = createServer(
      {
        ...this.identity,
        minVersion: 'TLSv1.2',
        requestTimeout: 12000,
        headersTimeout: 8000,
        maxHeaderSize: 8192,
      },
      (req, res) => {
        void this.handle(req, res).catch(() => this.reply(res, 400))
      }
    ))
    server.maxConnections = 24
    server.keepAliveTimeout = 3000
    server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => resolve())
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string' || this.closed) {
      server.close()
      throw Error('无法启动连接')
    }
    this.host = host
    this.port = addr.port
    if (resume) {
      this.saved = { host, port: this.port, identity: this.identity, grant: resume }
    }
  }

  invite(scope: Scope) {
    if (this.saved || !this.server?.listening || !scope.projects.length) {
      throw Error('无法创建配对邀请')
    }
    const value = secret()
    const expires = Date.now() + 120000
    this.invitation = { value, expires, scope }
    return { link: ['cowork://pair', this.host, this.port, this.pin, value].join('/'), expires }
  }

  close() {
    this.closed = true
    this.invitation = undefined
    this.saved = undefined
    this.server?.close()
    for (const socket of this.sockets) {
      socket.destroy()
    }
    this.challenges.clear()
    this.cursors.clear()
  }

  private reply(res: ServerResponse, status: number, data: object = {}) {
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        Connection: 'close',
      })
      res.end(JSON.stringify(data))
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const reply = (status: number, data?: object) => this.reply(res, status, data)
    if (this.closed) {
      return reply(403)
    }
    if (req.url === '/challenge' && req.method === 'GET') {
      const now = Date.now()
      for (const [key, deadline] of this.challenges) {
        if (deadline <= now) {
          this.challenges.delete(key)
        }
      }
      if (this.challenges.size >= 128) {
        return reply(429)
      }
      const nonce = secret()
      this.challenges.set(nonce, now + 30000)
      return reply(200, { nonce })
    }
    if (req.url !== '/v1' || req.method !== 'POST') {
      return reply(404)
    }
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) {
      raw += chunk
      if (raw.length > 4096) {
        return reply(413)
      }
    }
    const { data, signature } = signed.parse(JSON.parse(raw))
    const body = request.parse(JSON.parse(data))
    const deadline = this.challenges.get(body.nonce) ?? 0
    this.challenges.delete(body.nonce)
    if (deadline <= Date.now() || body.pin !== this.pin || this.closed) {
      return reply(401)
    }
    const grant = this.saved?.grant
    if (body.op === 'pair') {
      const invitation = this.invitation
      if (
        !invitation ||
        invitation.value !== body.invite ||
        invitation.expires <= Date.now() ||
        grant
      ) {
        return reply(410)
      }
      if (!signatureOK(body.key, data, signature)) {
        return reply(401)
      }
      this.invitation = undefined
      const confirmed = await this.hooks.confirm(shortCode(body.invite, body.key))
      if (!confirmed || this.closed || res.destroyed || invitation.expires <= Date.now()) {
        return reply(410)
      }
      try {
        await this.catalog.list(invitation.scope)
      } catch {
        return reply(403)
      }
      if (this.closed || res.destroyed || invitation.expires <= Date.now()) {
        return reply(410)
      }
      const paired = { id: randomUUID(), key: body.key, salt: secret(), scope: invitation.scope }
      const state = { identity: this.identity, host: this.host, port: this.port, grant: paired }
      this.hooks.changed(state)
      this.saved = state
      return reply(200, { grant: paired.id })
    }

    if (!grant || grant.id !== body.grant || !signatureOK(grant.key, data, signature)) {
      return reply(403)
    }
    if (body.op === 'unlink') {
      this.saved = undefined
      this.cursors.clear()
      this.hooks.changed(null)
      return reply(200, {})
    }
    if (this.active) {
      return reply(429)
    }
    this.active = true
    try {
      let output: object
      if (body.op === 'snapshot') {
        output = await this.catalog.snapshot(grant.scope, grant.salt)
      } else {
        const page = body.cursor ? this.cursors.get(body.cursor) : undefined
        if (body.cursor && page?.thread !== body.thread) {
          return reply(409)
        }
        const { turns, next } = await this.catalog.history(
          grant.scope,
          grant.salt,
          body.project,
          body.thread,
          page?.cursor
        )
        const cursor = next ? secret() : undefined
        if (cursor && next) {
          if (this.cursors.size >= 128) {
            this.cursors.delete(this.cursors.keys().next().value!)
          }
          this.cursors.set(cursor, { thread: body.thread, cursor: next })
        }
        output = { turns, cursor, thread: body.thread, project: body.project }
      }
      if (this.saved?.grant !== grant || this.closed) {
        return reply(403)
      }
      return reply(200, output)
    } catch (e) {
      if (e instanceof AccessLost) {
        this.saved = undefined
        this.cursors.clear()
        this.hooks.changed(null)
        return reply(403)
      }
      return reply(e instanceof MissingThread ? 409 : 503)
    } finally {
      this.active = false
    }
  }
}
