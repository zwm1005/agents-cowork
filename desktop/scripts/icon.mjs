import { chromium } from 'playwright-core'
import { mkdirSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
const dir = 'assets/Tandem.iconset'
mkdirSync(dir, { recursive: true })
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
})
try {
  const page = await browser.newPage()
  const mark = readFileSync('assets/mark.svg', 'utf8')
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const bytes = await page.evaluate(
        async ({ mark, n }) => {
          const canvas = document.createElement('canvas')
          canvas.width = canvas.height = n
          const img = new Image()
          img.src =
            'data:image/svg+xml,' +
            encodeURIComponent(mark.replace('<svg ', '<svg width="1024" height="1024" '))
          await img.decode()
          const margin = Math.round(n * 0.065)
          canvas.getContext('2d').drawImage(img, margin, margin, n - 2 * margin, n - 2 * margin)
          return canvas.toDataURL().split(',')[1]
        },
        { mark, n: size * scale }
      )
      writeFileSync(
        dir + '/icon_' + size + 'x' + size + (scale === 2 ? '@2x' : '') + '.png',
        Buffer.from(bytes, 'base64')
      )
    }
  }
  copyFileSync(dir + '/icon_512x512@2x.png', 'assets/icon.png')
  execFileSync('iconutil', ['-c', 'icns', dir, '-o', 'assets/icon.icns'])
} finally {
  await browser.close()
}
