import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { cleanMacBuild, macBuild } from './mac-build.mjs'

const { bundle, archive: zip } = macBuild('universal')
execFileSync('codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', bundle], {
  stdio: 'inherit',
})
execFileSync('codesign', ['--verify', '--deep', '--strict', bundle], { stdio: 'inherit' })
execFileSync('ditto', ['-c', '-k', '--keepParent', '--norsrc', bundle, zip])
execFileSync('unzip', ['-tq', zip])
console.log(zip, createHash('sha256').update(readFileSync(zip)).digest('hex'))
cleanMacBuild('universal')
