import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

const desktop = resolve(import.meta.dirname, '..')
const { version, build } = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'))
assert.equal(process.cwd(), desktop, '请在 desktop 目录运行')
assert.equal(build.appId, 'io.github.zwm1005.agentscowork')
assert.equal(build.productName, 'Agents CoWork')
assert.equal(build.directories.output, 'release/${version}')
assert.match(version, /^\d+\.\d+\.\d+$/)
const root = join(desktop, 'release', version)

export function macBuild(arch) {
  assert.equal(arch, 'universal')
  const bundle = join(root, 'mac-' + arch, build.productName + '.app')
  const archive = join(root, 'Agents-CoWork-' + version + '-Mac.zip')
  return { bundle, archive }
}

// 仅在调用方核验成品后清理本轮的 .app，保留同目录里的其他文件。
export function cleanMacBuild(arch) {
  const { bundle, archive } = macBuild(arch)
  if (!existsSync(bundle)) {
    return
  }
  assert.equal(realpathSync(bundle), bundle, '构建路径含符号链接，已停止清理')
  assert.equal(realpathSync(archive), archive, '安装包路径异常，已停止清理')
  const plist = join(bundle, 'Contents/Info.plist')
  const info = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist]))
  assert.equal(info.CFBundleIdentifier, build.appId)
  assert.equal(info.CFBundleShortVersionString, version)
  const processes = execFileSync('/bin/ps', ['-Aww', '-o', 'comm='], { encoding: 'utf8' })
  if (processes.split('\n').some((path) => path.startsWith(bundle + '/'))) {
    console.warn('应用正在使用，已保留构建副本', bundle)
    return
  }
  rmSync(bundle, { recursive: true })
  console.log('已清理构建副本', bundle)
}
