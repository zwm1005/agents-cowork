import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { win32 } from 'node:path'
import { build } from 'esbuild'
const out = await build({
  stdin: {
    contents:
      "export {findWindowsDsh} from './src/windows-dsh';export {windowsDshCommand} from './src/pwa/dsh-rpc'",
    resolveDir: process.cwd(),
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
})
const mod = { exports: {} }
new Function('module', 'exports', 'require', out.outputFiles[0].text)(
  mod,
  mod.exports,
  createRequire(import.meta.url)
)
const { findWindowsDsh, windowsDshCommand } = mod.exports
const env = {
  LOCALAPPDATA: 'C:\\Users\\测试 用户\\AppData\\Local',
  ProgramFiles: 'C:\\Program Files',
  SystemRoot: 'C:\\Windows',
  PATH: 'D:\\repo',
  DEEPSEEK_API_KEY: 'test',
  NODE_OPTIONS: 'test',
  CODEX_HOME: 'test',
}
const file = 'DeepSeek Harness.exe'
const installed = win32.join(env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', file)
const custom = 'D:\\工具 A&B\\DeepSeek Harness'
test('DeepSeek Windows · 仅选已核验的本机官方程序，支持默认目录、注册表与显式路径', async () => {
  assert.equal(await findWindowsDsh(env, async (p) => p === installed), installed)
  const other = win32.join(custom, file)
  const registry = async () => ['\\\\remote\\share', custom]
  assert.equal(await findWindowsDsh(env, async (p) => p === other, registry), other)
  assert.equal(await findWindowsDsh({ ...env, COWORK_DSH_EXE: other }, async () => true), other)
  await assert.rejects(findWindowsDsh(env, async () => false, registry))
  for (const bad of [
    'dsh.cmd',
    file,
    '\\\\remote\\share\\' + file,
    'C:\\tools\\dsh.exe',
    'C:\\tools\\bad:stream\\' + file,
  ]) {
    await assert.rejects(findWindowsDsh({ ...env, COWORK_DSH_EXE: bad }, async () => true))
  }
  await assert.rejects(
    findWindowsDsh({ ...env, COWORK_DSH_EXE: other }, async (p) => p === installed, registry)
  )
})
test('DeepSeek Windows · 使用随桌面端提供的 SDK，不经命令解释器、不传入用户密钥和 Node 选项', () => {
  const result = windowsDshCommand(win32.join(custom, file), env, 'C:\\temp')
  assert.deepEqual(result.args, [
    '--expose-internals',
    win32.join(
      custom,
      'resources',
      'app.asar',
      'dsh',
      'node_modules',
      '@deepseek-ai',
      'dsh-desktop-host',
      'lib',
      'cli.js'
    ),
  ])
  assert.equal(result.env.ELECTRON_RUN_AS_NODE, '1')
  assert.ok(!result.env.PATH.includes('repo'))
  for (const key of ['DEEPSEEK_API_KEY', 'CODEX_HOME', 'NODE_OPTIONS']) {
    assert.ok(!(key in result.env))
  }
})
