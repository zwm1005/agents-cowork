// 仅使用可信的本地 ZIP。应用、账号和测试数据均放在本次创建的临时目录内。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

const run = (file, ...args) => execFileSync(file, args, { encoding: 'utf8', timeout: 60000 })
export function packageInstaller(root, home) {
  assert.equal(process.platform, 'darwin')
  const { build, version } = JSON.parse(readFileSync('package.json', 'utf8'))
  const app = build.productName + '.app'
  const install = join(root, 'Applications', app)
  const userHome = join(root, 'user')
  const tmp = join(root, 'tmp')
  mkdirSync(tmp, { mode: 0o700 })
  mkdirSync(userHome, { mode: 0o700 })
  const env = {
    HOME: userHome,
    CFFIXED_USER_HOME: userHome,
    TMPDIR: tmp,
    USER: process.env.USER,
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    LANG: 'en_US.UTF-8',
    CODEX_HOME: join(userHome, '.codex'),
    DSH_HOME: join(userHome, '.dsh'),
  }
  const verify = (bundle, expected) => {
    const plist = join(bundle, 'Contents/Info.plist')
    const prop = (name) => run('/usr/bin/plutil', '-extract', name, 'raw', plist).trim()
    assert.equal(prop('CFBundleIdentifier'), build.appId)
    assert.equal(prop('CFBundleShortVersionString'), expected)
    run('/usr/bin/codesign', '--verify', '--deep', '--strict', bundle)
  }
  return function installZip(zip, legacy) {
    const dir = mkdtempSync(join(root, 'extracted-'))
    const expected = legacy ? '0.24.0' : version
    try {
      run('/usr/bin/ditto', '-x', '-k', resolve(zip), dir)
      const bundle = join(dir, app)
      verify(bundle, expected)
      rmSync(install, { force: true, recursive: true })
      run('/usr/bin/ditto', bundle, install)
      verify(install, expected)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    return {
      cwd: root,
      env,
      executablePath: join(install, 'Contents/MacOS', build.productName),
      args: [
        '--user-data-dir=' + home,
        '--use-mock-keychain',
        '--disable-background-networking',
        '--no-proxy-server',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost',
      ],
    }
  }
}
