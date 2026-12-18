import { build } from 'esbuild'
import { copyFileSync, mkdirSync } from 'node:fs'
mkdirSync('build', { recursive: true })
for (const [src, out] of [
  ['standalone', 'mobile-main'],
  ['preload', 'mobile-preload'],
]) {
  await build({
    entryPoints: ['src/mobile/' + src + '.ts'],
    outfile: 'build/' + out + '.cjs',
    external: ['electron'],
    platform: 'node',
    target: 'node22',
    bundle: true,
    minify: true,
  })
}
for (const file of ['mobile.html', 'mobile.js']) {
  copyFileSync('src/mobile/' + file, 'build/' + file)
}
copyFileSync('assets/mark.svg', 'build/mark.svg')
