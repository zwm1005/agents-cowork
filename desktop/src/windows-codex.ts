import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { win32 as path } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const local = (value: string | undefined): value is string => !!value && /^[a-z]:[\\/]/i.test(value)
const present = (file: string) => {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

// 不从当前项目、消息正文、PATH 或命令脚本查找程序。商店版的安装目录随版本变化。
async function storeDirectory(root: string) {
  const shell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const command = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1 -ExpandProperty InstallLocation',
  ].join('\n')
  const { stdout } = await run(
    shell,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
    {
      cwd: root,
      windowsHide: true,
      timeout: 6000,
      maxBuffer: 16384,
      encoding: 'utf8',
    }
  )
  return stdout.trim()
}

export async function findWindowsCodex(
  env: NodeJS.ProcessEnv,
  available = present,
  getStore = storeDirectory
) {
  const explicit = env.CODEX_CLI_PATH
  if (explicit) {
    if (
      local(explicit) &&
      path.basename(explicit).toLowerCase() === 'codex.exe' &&
      available(explicit)
    ) {
      return explicit
    }
    throw Error('请检查 CODEX_CLI_PATH 指向的本机 codex.exe')
  }
  const bundled = (dir: string) => [
    path.join(dir, 'resources', 'codex-cli', 'bin', 'codex.exe'),
    path.join(dir, 'resources', 'codex-cli', 'codex.exe'),
    path.join(dir, 'resources', 'codex.exe'),
    path.join(dir, 'resources', 'bin', 'codex.exe'),
  ]
  const candidates: string[] = []
  if (local(env.LOCALAPPDATA)) {
    candidates.push(
      path.join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin', 'codex.exe'),
      path.join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'),
      ...bundled(path.join(env.LOCALAPPDATA, 'Programs', 'Codex'))
    )
  }
  if (local(env.ProgramFiles)) {
    candidates.push(...bundled(path.join(env.ProgramFiles, 'Codex')))
  }
  if (local(env.USERPROFILE)) {
    candidates.push(path.join(env.USERPROFILE, '.local', 'bin', 'codex.exe'))
  }
  const installed = candidates.find(available)
  if (installed) {
    return installed
  }
  const system = env.SystemRoot || env.WINDIR
  if (local(system)) {
    const folder = await getStore(system).catch(() => '')
    if (local(folder)) {
      const file = bundled(path.join(folder, 'app')).find(available)
      if (file) {
        return file
      }
    }
  }
  throw Error('请安装并启动 Windows 版 Codex，或设置 CODEX_CLI_PATH')
}

let cached: string | undefined
export async function windowsServer() {
  if (!cached || !present(cached)) {
    cached = await findWindowsCodex(process.env)
  }
  return cached
}

export function windowsEnvironment(env: NodeJS.ProcessEnv, home: string, temp: string) {
  const root = env.SystemRoot || env.WINDIR
  if (!local(root)) {
    throw Error('无法确认 Windows 系统目录')
  }
  return {
    SystemRoot: root,
    WINDIR: root,
    USERPROFILE: env.USERPROFILE,
    USERNAME: env.USERNAME,
    HOME: env.USERPROFILE,
    LOCALAPPDATA: env.LOCALAPPDATA,
    APPDATA: env.APPDATA,
    ProgramData: env.ProgramData,
    PATH: [path.join(root, 'System32'), root].join(';'),
    TMP: temp,
    TEMP: temp,
    CODEX_HOME: home,
  }
}

export function sameWindowsFolder(actual: unknown, expected: string) {
  if (typeof actual !== 'string' || !local(expected)) {
    return false
  }
  const value = actual.replace(/^\\\\\?\\/, '')
  return local(value) && path.relative(value, expected) === ''
}

// 只接受本机盘符路径。Codex 可能返回 Win32 长路径前缀或正斜杠。
export function windowsWorkspacePath(input: unknown) {
  if (typeof input !== 'string') {
    return ''
  }
  const value = input.replace(/^\\\\\?\\/, '').replaceAll('/', '\\')
  if (
    !local(value) ||
    !value.slice(3).replaceAll('\\', '') ||
    /[:\u0000-\u001f]/.test(value.slice(2)) ||
    value.split('\\').some((part) => /[ .]$/.test(part))
  ) {
    return ''
  }
  const result = path.normalize(value).replace(/\\$/, '')
  return result[0].toUpperCase() + result.slice(1)
}
