import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'

const out = await build({
  entryPoints: ['src/mac-codex.ts'],
  platform: 'node',
  format: 'esm',
  bundle: true,
  write: false,
})
const { findMacCodex, macExecutable } = await import(
  'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].contents).toString('base64')
)

test('Mac · 手选优先，应用移动后依次查询运行中、协议注册和系统安装信息', async () => {
  const picked = '/之前的路径/Codex.app'
  const fallback = '/外置磁盘/研发工具/Codex 工作版.app'
  const other = '/其他位置/Codex.app'
  const installed = '/个人空间/同事 甲/重命名.app'
  const available = new Set([picked, fallback, other, installed])
  const locate = async (app) => (available.has(app) ? app + '/bin' : undefined)
  let queries = 0
  const registered = async () => {
    queries++
    return other
  }
  const discover = async () => ({ running: [fallback], installed: [fallback, other, installed] })
  const find = () => findMacCodex(picked, registered, discover, locate)
  assert.equal(await find(), picked + '/bin')
  available.delete(picked)
  assert.equal(await find(), fallback + '/bin')
  assert.equal(queries, 0)
  available.delete(fallback)
  assert.equal(await find(), other + '/bin')
  assert.equal(queries, 1)
  available.delete(other)
  assert.equal(await find(), installed + '/bin')
  available.clear()
  await assert.rejects(find(), /mac_missing/)
})

test(
  'Mac · 拒绝未通过签名检查的应用和包外程序',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'td-mac-')))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const app = join(root, '选择的 Codex.app')
    const dir = join(app, 'Contents/Resources')
    mkdirSync(join(dir, 'bin'), { recursive: true })
    const outside = join(root, 'codex')
    writeFileSync(outside, '', { mode: 0o700 })
    symlinkSync(outside, join(dir, 'codex'))
    assert.equal(await macExecutable(app, async () => {}), undefined)
    const binary = join(dir, 'bin/codex')
    writeFileSync(binary, '', { mode: 0o700 })
    const bad = (path) =>
      macExecutable(path, async () => {
        throw new Error('invalid signature')
      })
    await assert.rejects(
      findMacCodex(app, undefined, async () => ({ running: [], installed: [] }), bad),
      /mac_unverified/
    )
    const checks = []
    assert.equal(await macExecutable(app, async (path) => checks.push(path)), binary)
    assert.deepEqual(checks, [app])
    const cli = join(dir, 'codex-cli')
    mkdirSync(cli)
    writeFileSync(join(cli, 'codex-package.json'), JSON.stringify({ entrypoint: '新版入口' }))
    writeFileSync(join(cli, '新版入口'), '', { mode: 0o700 })
    assert.equal(await macExecutable(app, async () => {}), join(cli, '新版入口'))
  }
)
