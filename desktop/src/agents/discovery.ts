import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { access, lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { findMacCodex, macExecutable } from '../mac-codex'
import { findWindowsCodex, windowsWorkspacePath } from '../windows-codex'
import { proxySchema } from './proxy'

const label = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\p{C}]+$/u)
const reference = z.string().regex(/^[a-zA-Z0-9_.:-]{1,160}$/)
const local = { label, networkRef: reference }
const standalone = { ...local, proxy: proxySchema.optional() }
const path = z
  .string()
  .max(4096)
  .regex(/^[^\p{C}]+$/u)
  .refine(isAbsolute)
const args = z
  .array(
    z
      .string()
      .max(2048)
      .regex(/^[^\x00-\x1f\x7f]*$/)
  )
  .max(32)

// 桌面版走主进程原有的发现和校验逻辑。自定义路径只在本机设置阶段接受。
export const agentDefinition = z.union([
  z.strictObject({ ...local, kind: z.enum(['codex', 'dsh']), source: z.literal('desktop') }),
  z.strictObject({
    ...standalone,
    kind: z.enum(['codex', 'claude']),
    source: z.literal('cli'),
    path,
  }),
  z.strictObject({
    ...standalone,
    kind: z.literal('acp'),
    source: z.enum(['opencode', 'qoder', 'workbuddy']),
    path,
  }),
  z.strictObject({
    ...standalone,
    kind: z.literal('acp'),
    source: z.literal('custom'),
    path,
    args,
  }),
  z.strictObject({
    label,
    kind: z.literal('a2a'),
    source: z.literal('remote'),
    bindingRef: reference,
  }),
])
export type AgentDefinition = z.infer<typeof agentDefinition>
export type DesktopPrograms = {
  codex?: () => Promise<string>
  dsh?: () => Promise<string>
}
export type Program = { executable: string; args: string[]; digest: string; sha256?: string }
export type ProbeEnvironment = { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal }

export class DiscoveryError extends Error {
  constructor(
    readonly code: 'missing' | 'invalidProgram' | 'changed' | 'authRequired' | 'unsupportedVersion'
  ) {
    super(code)
  }
}

function fileKey(info: BigIntStats) {
  return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs, info.mode].join(':')
}

// 独立 CLI 必须是本平台的原生入口。脚本、包管理器包装器不交给 shell 解释。
function nativeHeader(header: Buffer) {
  if (process.platform === 'win32') {
    return header.readUInt16BE() === 0x4d5a
  }
  if (process.platform === 'darwin') {
    return [0xcffaedfe, 0xfeedfacf, 0xcafebabe, 0xcafebabf].includes(header.readUInt32BE())
  }
  return header.readUInt32BE() === 0x7f454c46
}

function validPath(file: string, codex: boolean) {
  if (process.platform === 'win32') {
    return (
      !!windowsWorkspacePath(file) &&
      /\.exe$/i.test(file) &&
      (!codex || basename(file).toLowerCase() === 'codex.exe')
    )
  }
  return isAbsolute(file)
}

async function desktopCodex() {
  if (process.platform === 'darwin') {
    return findMacCodex()
  }
  if (process.platform === 'win32') {
    return findWindowsCodex(process.env)
  }
  throw new DiscoveryError('missing')
}

// Mac 应用安装的命令可能是指向签名包内启动脚本的链接。只识别该固定布局，
// 交由桌面同一套签名校验定位原生文件，不读取或解释脚本中的命令。
async function programPath(file: string, definition: AgentDefinition) {
  const path = await realpath(file)
  const wrapper = '/Contents/Resources/codex-cli/bin/codex'
  if (
    process.platform === 'darwin' &&
    definition.kind === 'codex' &&
    definition.source === 'cli' &&
    path.endsWith(wrapper)
  ) {
    const native = await macExecutable(path.slice(0, -wrapper.length))
    if (!native || native === path) {
      throw new DiscoveryError('invalidProgram')
    }
    return native
  }
  return path
}

/** 不运行候选程序。主进程可注入当前选中的 Codex 和已验签的 DSH 定位器。 */
export function createProgramDiscovery(desktop: DesktopPrograms = {}) {
  // 只有同一文件且元数据未变化才复用散列；路径、链接和可执行权限每次重验。
  const digests = new Map<string, Pick<Program, 'digest' | 'sha256'>>()
  return async (definition: Exclude<AgentDefinition, { kind: 'a2a' }>): Promise<Program> => {
    try {
      const locate = definition.kind === 'codex' ? (desktop.codex ?? desktopCodex) : desktop.dsh
      const file = definition.source === 'desktop' ? await locate?.() : definition.path
      if (!file) {
        throw new DiscoveryError('missing')
      }
      if (!validPath(file, definition.kind === 'codex')) {
        throw new DiscoveryError('invalidProgram')
      }
      const executable = await programPath(file, definition)
      if (!validPath(executable, definition.kind === 'codex')) {
        throw new DiscoveryError('invalidProgram')
      }
      const info = await lstat(executable, { bigint: true })
      if (!info.isFile() || info.size < 4n || (process.platform !== 'win32' && info.mode & 2n)) {
        throw new DiscoveryError('invalidProgram')
      }
      await access(executable, constants.X_OK)
      const key = fileKey(info)
      const cacheKey = [definition.source, executable, key].join('\0')
      let digest = digests.get(cacheKey)
      if (!digest) {
        const fd = await open(
          executable,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
        )
        try {
          if (fileKey(await fd.stat({ bigint: true })) !== key) {
            throw new DiscoveryError('changed')
          }
          const header = Buffer.alloc(4)
          await fd.read(header, 0, header.length, 0)
          if (definition.source !== 'desktop' && !nativeHeader(header)) {
            throw new DiscoveryError('invalidProgram')
          }
          const hash = createHash('sha256').update(key)
          const content =
            definition.source === 'cli' || definition.source === 'opencode'
              ? createHash('sha256')
              : undefined
          for await (const chunk of fd.createReadStream({ autoClose: false })) {
            hash.update(chunk)
            content?.update(chunk)
          }
          if (fileKey(await fd.stat({ bigint: true })) !== key) {
            throw new DiscoveryError('changed')
          }
          digest = {
            digest: hash.digest('hex'),
            ...(content ? { sha256: content.digest('hex') } : {}),
          }
        } finally {
          await fd.close()
        }
        if (digests.size >= 128) {
          digests.clear()
        }
        digests.set(cacheKey, digest)
      }
      if (
        (await programPath(file, definition)) !== executable ||
        fileKey(await lstat(executable, { bigint: true })) !== key
      ) {
        throw new DiscoveryError('changed')
      }
      const args =
        definition.source === 'opencode'
          ? ['acp']
          : definition.source === 'qoder' || definition.source === 'workbuddy'
            ? ['--acp']
            : definition.source === 'custom'
              ? [...definition.args]
              : []
      return { executable, args, ...digest }
    } catch (error) {
      if (error instanceof DiscoveryError) {
        throw error
      }
      const code = (error as NodeJS.ErrnoException)?.code
      throw new DiscoveryError(
        code === 'ENOENT' || (error as Error)?.message === 'mac_missing'
          ? 'missing'
          : 'invalidProgram'
      )
    }
  }
}

// 仅供协议握手，真实账号和项目不进入临时目录。隔离工具权限仍由具体驱动验证。
export async function withProbeDirectory<T>(
  signal: AbortSignal,
  probe: (env: ProbeEnvironment) => Promise<T>
) {
  const cwd = await mkdtemp(join(tmpdir(), 'cowork-agent-probe-'))
  try {
    signal.throwIfAborted()
    const env: NodeJS.ProcessEnv = { HOME: cwd, TMPDIR: cwd, PATH: '/usr/bin:/bin' }
    if (process.platform === 'win32') {
      const root = process.env.SystemRoot
      if (!root || !/^[a-z]:[\\/]/i.test(root)) {
        throw new DiscoveryError('invalidProgram')
      }
      Object.assign(env, {
        SystemRoot: root,
        WINDIR: root,
        USERPROFILE: cwd,
        TEMP: cwd,
        TMP: cwd,
        PATH: join(root, 'System32'),
      })
    }
    // 即使适配器没有及时响应取消，也不接纳迟到的握手结果。
    return await new Promise<T>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      probe({ cwd, env, signal }).then(resolve, reject)
    })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}
