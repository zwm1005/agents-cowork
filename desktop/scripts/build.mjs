import { build } from 'esbuild'
import {
  mkdirSync,
  copyFileSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
} from 'node:fs'
import { join } from 'node:path'
import './build-mobile.mjs'

mkdirSync('build', { recursive: true })
mkdirSync('runtime', { recursive: true })
await build({
  entryPoints: ['src/pwa/mac.ts'],
  platform: 'node',
  target: 'node22',
  bundle: true,
  minify: true,
  outfile: 'runtime/phone-host.cjs',
})
for (const name of ['updates/bootstrap', 'main', 'preload', 'dispatch-mcp', 'view']) {
  const browser = name === 'view'
  const result = await build({
    entryPoints: ['src/' + name + (browser ? '.tsx' : '.ts')],
    bundle: true,
    platform: browser ? 'browser' : 'node',
    target: browser ? 'chrome120' : 'node22',
    format: browser ? 'iife' : 'cjs',
    outfile:
      name === 'updates/bootstrap'
        ? 'build/main.cjs'
        : name === 'main'
          ? 'build/application.cjs'
          : 'build/' + name + (browser ? '.js' : '.cjs'),
    external: browser ? [] : ['electron', 'bufferutil', 'utf-8-validate'],
    define: {
      'process.env.NODE_ENV': '"production"',
      __UPDATES__: 'null',
      __TEAM_RELAY__: 'null',
      __HAS_TEAM_RELAY__: 'false',
    },
    legalComments: 'eof',
    minify: true,
    metafile: true,
  })
  if (Object.keys(result.metafile.inputs).some((k) => k.includes('peerjs/'))) {
    throw Error('unexpected signaling provider')
  }
}
copyFileSync('build/dispatch-mcp.cjs', 'runtime/dispatch-mcp.cjs')
copyFileSync('assets/icon.png', 'build/tray.png')
copyFileSync('assets/mark.svg', 'build/mark.svg')
copyFileSync('src/index.html', 'build/index.html')
copyFileSync('../LICENSE', 'build/LICENSE.txt')
const blocks = [
  'Agents CoWork • AGPL-3.0-only\nhttps://github.com/zwm1005/agents-cowork',
]
for (const [folder, pkg] of Object.entries(
  JSON.parse(readFileSync('package-lock.json')).packages
)) {
  if (!folder || !existsSync(folder)) {
    continue
  }
  const file = readdirSync(folder).find((f) => /^licen[sc]e(\.(txt|md))?$/i.test(f))
  if (file) {
    blocks.push(folder + ' ' + pkg.version + '\n' + readFileSync(join(folder, file), 'utf8'))
  }
}
writeFileSync('build/NOTICE.txt', blocks.join('\n\n'))
