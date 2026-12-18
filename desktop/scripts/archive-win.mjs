import { execFileSync } from 'node:child_process'
import { resolve, join } from 'node:path'
import { createHash } from 'node:crypto'
import { readFileSync, renameSync, mkdtempSync, existsSync, unlinkSync, rmdirSync } from 'node:fs'
const { version, build } = JSON.parse(readFileSync('package.json', 'utf8'))
const root = resolve(build.directories.output.replace('${version}', version))
const stage = mkdtempSync(join(root, '.stage-'))
const base = 'Agents CoWork'
const unpacked = join(root, 'win-unpacked')
const zip = join(root, 'Agents-CoWork-' + version + '-Win11-x64.zip')
if (
  !existsSync(join(unpacked, 'resources', 'dispatch-mcp.cjs')) ||
  !existsSync(join(unpacked, 'Agents CoWork.exe'))
) {
  throw Error('缺少桌面程序或派单组件')
}
renameSync(unpacked, join(stage, base))
try {
  const archive = join(stage, 'win.zip')
  execFileSync('zip', ['-q', '-r', '-X', archive, base], { cwd: stage })
  execFileSync('unzip', ['-tq', archive])
  renameSync(archive, zip)
} finally {
  renameSync(join(stage, base), unpacked)
  if (existsSync(join(stage, 'win.zip'))) {
    unlinkSync(join(stage, 'win.zip'))
  }
  rmdirSync(stage)
}
console.log(zip, createHash('sha256').update(readFileSync(zip)).digest('hex'))
