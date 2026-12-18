import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
process.chdir(fileURLToPath(new URL('../', import.meta.url)))
const dir = '../.build/pwa/'
const src = 'src/pwa/'
const web = dir + 'web/cowork/'
mkdirSync(web, { recursive: true })
await build({
  entryPoints: [src + 'mac.ts'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  outfile: dir + 'mac.cjs',
})
await build({
  entryPoints: [src + 'app.tsx'],
  bundle: true,
  platform: 'browser',
  minify: true,
  target: 'safari16',
  outfile: web + 'app.js',
  legalComments: 'none',
})
for (const name of ['index.html', 'manifest.webmanifest']) {
  copyFileSync(src + name, web + name)
}
for (const size of [180, 192, 512]) {
  execFileSync('sips', [
    '-Z',
    String(size),
    '../ios/CoWork/Assets.xcassets/AppIcon.appiconset/AppIcon.png',
    '--out',
    web + 'icon-' + size + '.png',
  ])
}
const worker = readFileSync(src + 'sw.js', 'utf8')
const hash = createHash('sha256').update(worker)
for (const name of readdirSync(web).sort()) {
  if (name !== 'sw.js') {
    hash.update(readFileSync(web + name))
  }
}
writeFileSync(web + 'sw.js', worker.replace('__VERSION__', hash.digest('hex').slice(0, 16)))
