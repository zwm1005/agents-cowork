import { build } from 'esbuild'
import { localization } from './localize.mjs'
import {
  mkdirSync,
  copyFileSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
} from 'node:fs'
import { join } from 'node:path'

// 发布包只允许嵌入公开的 HTTPS 站点根地址。开发环境的回环服务不写入程序配置。
const cloudOrigin =
  process.env.ACW_CLOUD_ORIGIN ??
  (process.argv.includes('--official') ? 'https://cowork.werfamily.fun' : '')
if (
  cloudOrigin &&
  (!cloudOrigin.startsWith('https://') || new URL(cloudOrigin).origin !== cloudOrigin)
) {
  throw Error('ACW_CLOUD_ORIGIN 必须为公开 HTTPS 站点根地址，不含路径、账号或查询参数')
}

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
    plugins: browser ? [localization] : [],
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
      __CLOUD_ORIGIN__: JSON.stringify(cloudOrigin),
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
const devEndpoint = process.env.ACW_CLOUD || ''
if (!cloudOrigin && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(devEndpoint)) {
  const ws = new URL(devEndpoint).origin.replace('http:', 'ws:')
  writeFileSync(
    'build/index.html',
    readFileSync('src/index.html', 'utf8').replace(
      'connect-src wss:;',
      'connect-src wss: ' + ws + ';'
    )
  )
} else {
  copyFileSync('src/index.html', 'build/index.html')
}
copyFileSync('../LICENSE', 'build/LICENSE.txt')
const blocks = ['Agents CoWork • AGPL-3.0-only\nhttps://github.com/zwm1005/agents-cowork']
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
