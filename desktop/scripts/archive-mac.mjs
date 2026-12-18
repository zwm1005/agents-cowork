import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
const { version, build } = JSON.parse(readFileSync('package.json', 'utf8'))
const bundle = resolve(
  build.directories.output.replace('${version}', version),
  'mac-universal/Agents CoWork.app'
)
const zip = resolve(
  build.directories.output.replace('${version}', version),
  'Agents-CoWork-' + version + '-Mac.zip'
)
execFileSync('codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', bundle], {
  stdio: 'inherit',
})
execFileSync('codesign', ['--verify', '--deep', '--strict', bundle], { stdio: 'inherit' })
execFileSync('ditto', ['-c', '-k', '--keepParent', '--norsrc', bundle, zip])
execFileSync('unzip', ['-tq', zip])
console.log(zip, createHash('sha256').update(readFileSync(zip)).digest('hex'))
