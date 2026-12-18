import { createHash, verify } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { z } from 'zod'

// 启动器只接受这一种应用包。包中不包含原生可执行文件，也不能指定目的路径。
export const files = [
  'application.cjs',
  'preload.cjs',
  'index.html',
  'view.js',
  'view.css',
  'tray.png',
  'mark.svg',
  'mobile-main.cjs',
  'mobile-preload.cjs',
  'mobile.html',
  'mobile.js',
  'NOTICE.txt',
  'phone-host.cjs',
  'dispatch-mcp.cjs',
]
export const maxPackage = 16 * 1024 * 1024
export const maxManifest = 16 * 1024
const version = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/
const sha = z.string().regex(/^[0-9a-f]{64}$/)
const manifest = z.strictObject({
  product: z.literal('io.github.zwm1005.agentscowork'),
  channel: z.literal('team'),
  format: z.literal(1),
  version: z.string().regex(version),
  electron: z.string().regex(version),
  bytes: z.number().int().positive().max(maxPackage),
  sha256: sha,
  files: z.record(z.string(), sha),
  notes: z.string().max(600),
})
type Manifest = z.infer<typeof manifest>
export type UpdateChannel = { publicKey: string; token: string }
export type Selection = {
  version: string
  directory?: string
  trial?: boolean
  failed?: string
}
export const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
export function compare(a: string, b: string) {
  const x = a.split('.').map(Number)
  const y = b.split('.').map(Number)
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}
function check(condition: unknown): asserts condition {
  if (!condition) {
    throw Error('更新文件校验失败')
  }
}
function regular(path: string, limit: number) {
  const stat = lstatSync(path)
  check(stat.isFile() && stat.nlink === 1 && stat.size <= limit)
  return readFileSync(path)
}

export function readManifest(input: Buffer, publicKey: string) {
  check(input.length <= maxManifest)
  const envelope = z
    .strictObject({
      manifest: z.string(),
      signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
    })
    .parse(JSON.parse(input.toString('utf8')))
  check(
    verify(
      null,
      Buffer.from(envelope.manifest),
      publicKey,
      Buffer.from(envelope.signature, 'base64')
    )
  )
  const info = manifest.parse(JSON.parse(envelope.manifest))
  check(Object.keys(info.files).length === files.length && files.every((f) => !!info.files[f]))
  return info
}

export class UpdateStore {
  readonly root: string
  readonly publicKey: string
  readonly base: string
  readonly electron: string
  constructor(data: string, publicKey: string, base: string, electron: string) {
    this.publicKey = publicKey
    this.base = base
    this.electron = electron
    this.root = join(data, 'desktop-updates-v1')
  }
  private versions() {
    if (!existsSync(this.root)) {
      return []
    }
    check(lstatSync(this.root).isDirectory())
    return readdirSync(this.root)
      .filter((v) => version.test(v) && compare(v, this.base) > 0)
      .sort((a, b) => compare(b, a))
  }
  private validate(directory: string, expected: string) {
    check(lstatSync(directory).isDirectory())
    const info = readManifest(regular(join(directory, 'release.json'), maxManifest), this.publicKey)
    check(info.version === expected && info.electron === this.electron)
    for (const file of files) {
      check(hash(regular(join(directory, file), maxPackage)) === info.files[file])
    }
    return info
  }
  // 下载与启动分离。仅主进程可试运行新版本，独立的 MCP 进程只加载已正常启动的版本。
  select(trialAllowed: boolean): Selection {
    let failed: string | undefined
    let versions: string[]
    try {
      versions = this.versions()
    } catch {
      return { version: this.base }
    }
    for (const v of versions) {
      const directory = join(this.root, v)
      try {
        this.validate(directory, v)
        if (existsSync(join(directory, 'good'))) {
          return { version: v, directory, failed }
        }
        // 有更新启动失败时只选已经确认过的旧版本，不再依次试跑其他待安装包。
        if (!trialAllowed || failed) {
          continue
        }
        // 主界面首次渲染后才确认版本。若上次启动未确认，下次回到此前成功的版本。
        writeFileSync(join(directory, 'trial'), '', { flag: 'wx', mode: 0o600 })
        return { version: v, directory, trial: true, failed }
      } catch {
        failed ??= v
      }
    }
    return { version: this.base, failed }
  }
  confirm(selected: Selection) {
    if (!selected.trial || !selected.directory) {
      return
    }
    renameSync(join(selected.directory, 'trial'), join(selected.directory, 'good'))
    selected.trial = false
    // 仅清理更新目录中已被替代的完整版本，保留本次与上次可用版本。
    try {
      let previous = false
      for (const v of this.versions()) {
        if (compare(v, selected.version) >= 0) {
          continue
        }
        const dir = join(this.root, v)
        if (!previous && existsSync(join(dir, 'good'))) {
          this.validate(dir, v)
          previous = true
          continue
        }
        if (lstatSync(dir).isDirectory()) {
          rmSync(dir, { recursive: true })
        }
      }
    } catch {
      // 文件被占用不影响当前版本。
    }
  }
  staged(info: Manifest) {
    const dir = join(this.root, info.version)
    if (!existsSync(dir)) {
      return false
    }
    const saved = this.validate(dir, info.version)
    check(saved.sha256 === info.sha256 && !existsSync(join(dir, 'trial')))
    return true
  }
  install(metadata: Buffer, payload: Buffer, current: string) {
    const info = readManifest(metadata, this.publicKey)
    check(compare(info.version, current) > 0 && compare(info.version, this.base) > 0)
    check(
      info.electron === this.electron &&
        info.bytes === payload.length &&
        hash(payload) === info.sha256
    )
    const data = JSON.parse(
      gunzipSync(payload, { maxOutputLength: 48 * 1024 * 1024 }).toString('utf8')
    )
    check(data && typeof data === 'object' && Object.keys(data).length === files.length)
    mkdirSync(this.root, { mode: 0o700, recursive: true })
    check(lstatSync(this.root).isDirectory())
    const temp = mkdtempSync(join(this.root, '.incoming-'))
    try {
      for (const file of files) {
        check(typeof data[file] === 'string')
        const bytes = Buffer.from(data[file], 'base64')
        check(hash(bytes) === info.files[file])
        writeFileSync(join(temp, file), bytes, { flag: 'wx', mode: 0o600 })
      }
      writeFileSync(join(temp, 'release.json'), metadata, { flag: 'wx', mode: 0o600 })
      this.validate(temp, info.version)
      renameSync(temp, join(this.root, info.version))
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }
}
