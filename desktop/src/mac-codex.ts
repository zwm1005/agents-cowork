import { execFile } from 'node:child_process'
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

// 只向 macOS 查询 Codex 的应用标识。无需猜测用户名、磁盘、应用目录或包名。
export async function systemMacApps(): Promise<{ running: string[]; installed: string[] }> {
  const query = `
    ObjC.import('AppKit')
    const id = 'com.openai.codex'
    const running = ObjC.unwrap($.NSRunningApplication.runningApplicationsWithBundleIdentifier(id))
    const installed = ObjC.unwrap($.NSWorkspace.sharedWorkspace.URLsForApplicationsWithBundleIdentifier(id))
    JSON.stringify({
      running: running.map(app => ObjC.unwrap(app.bundleURL.path)),
      installed: installed.map(url => ObjC.unwrap(url.path))
    })
  `
  const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', query], {
    timeout: 3500,
    maxBuffer: 65536,
  })
  const result = JSON.parse(stdout)
  const paths = (list: unknown) =>
    Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : []
  return { running: paths(result.running), installed: paths(result.installed) }
}

// 系统注册信息和手选路径都只作为候选。核验每一份应用的签名，拒绝指向包外的程序。
async function verifyBundle(bundle: string) {
  await run(
    '/usr/bin/codesign',
    [
      '--verify',
      '--strict',
      '-R=anchor apple generic and identifier "com.openai.codex" and certificate leaf[subject.OU] = "2DC432GLL2"',
      bundle,
    ],
    { timeout: 12000 }
  )
}

function* entries(resources: string) {
  const cli = join(resources, 'codex-cli')
  // 优先使用原生程序，另兼容由应用清单声明的入口和早期版本。
  yield join(cli, 'CodexCLI.app/Contents/MacOS/codex')
  try {
    const manifest = JSON.parse(readFileSync(join(cli, 'codex-package.json'), 'utf8'))
    const entry = manifest.entrypoint
    if (typeof entry === 'string' && !isAbsolute(entry) && !entry.split('/').includes('..')) {
      yield join(cli, entry)
    }
  } catch {
    // 旧版没有 CLI 清单。
  }
  yield join(resources, 'codex')
  yield join(cli, 'bin/codex')
  yield join(resources, 'bin/codex')
}

export async function macExecutable(bundle: string, verify = verifyBundle) {
  if (!isAbsolute(bundle) || !bundle.toLowerCase().endsWith('.app')) {
    return
  }
  const root = realpathSync(bundle)
  await verify(root)
  for (const file of entries(join(root, 'Contents/Resources'))) {
    try {
      const binary = realpathSync(file)
      if (binary.startsWith(root + sep) && statSync(binary).isFile()) {
        accessSync(binary, constants.X_OK)
        return binary
      }
    } catch {
      continue
    }
  }
}

export async function findMacCodex(
  preferred?: string,
  registered?: () => Promise<string>,
  discover = systemMacApps,
  locate = macExecutable
) {
  const tried = new Set<string>()
  let invalid = false
  const probe = async (bundle?: string) => {
    if (!bundle || tried.has(bundle)) {
      return
    }
    tried.add(bundle)
    try {
      return await locate(bundle)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        invalid = true
      }
    }
  }
  const selected = await probe(preferred)
  if (selected) {
    return selected
  }
  const { running, installed } = await discover().catch(() => ({ running: [], installed: [] }))
  for (const bundle of running) {
    const binary = await probe(bundle)
    if (binary) {
      return binary
    }
  }
  const handler = await registered?.().catch(() => undefined)
  for (const bundle of [handler, ...installed]) {
    const binary = await probe(bundle)
    if (binary) {
      return binary
    }
  }
  throw Error(invalid ? 'mac_unverified' : 'mac_missing')
}
