import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { join, win32 } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { parse } from 'smol-toml'

const out = await build({
  stdin: {
    contents:
      "export * from './src/windows-codex';export { DispatchHost } from './src/dispatch-host'",
    resolveDir: process.cwd(),
  },
  platform: 'node',
  format: 'esm',
  bundle: true,
  write: false,
})
const {
  findWindowsCodex,
  windowsEnvironment,
  windowsWorkspacePath,
  sameWindowsFolder,
  DispatchHost,
} = await import(
  'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].contents).toString('base64')
)
const local = 'C:\\Users\\测试 名\\AppData\\Local'
const env = {
  LOCALAPPDATA: local,
  SystemRoot: 'C:\\Windows',
  USERPROFILE: 'C:\\Users\\测试 名',
  PATH: 'D:\\repo',
  SECRET: 'not-sent',
}
test('Windows · 本机用户目录、商店版和指定路径，仅启动原生 Codex 程序', async () => {
  const exe = win32.join(local, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')
  assert.equal(await findWindowsCodex(env, (path) => path === exe), exe)
  const store = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1'
  const resource = win32.join(store, 'app', 'resources', 'codex.exe')
  assert.equal(
    await findWindowsCodex(
      env,
      (path) => path === resource,
      async () => store
    ),
    resource
  )
  assert.equal(await findWindowsCodex({ CODEX_CLI_PATH: exe }, () => true), exe)
  for (const path of ['codex.exe', 'D:\\bad.cmd', '\\\\server\\bin\\codex.exe']) {
    await assert.rejects(findWindowsCodex({ CODEX_CLI_PATH: path }, () => true))
  }
  await assert.rejects(
    findWindowsCodex(
      env,
      () => false,
      async () => ''
    )
  )
  const clean = windowsEnvironment(env, 'home', 'temp')
  assert.equal(clean.CODEX_HOME, 'home')
  assert(!clean.PATH.includes('repo'))
  assert.equal(clean.SECRET, undefined)
  const alternate = windowsEnvironment({ WINDIR: 'E:\\System' }, 'home', 'temp')
  assert.equal(alternate.SystemRoot, 'E:\\System')
  assert(!alternate.PATH.includes('C:'))
  assert(sameWindowsFolder('\\\\?\\' + local, local))
  assert(sameWindowsFolder(local.toLowerCase(), local))
  assert(!sameWindowsFolder('D:\\work', local))
})
test('Windows · 迁移旧版 MCP 路径，保留手动配置', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'td-win-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'config.toml')
  function make(dir, name = 'Tandem Desk') {
    const h = new DispatchHost(
      file,
      join(root, 'dispatch.json'),
      win32.join(dir, name + '.exe'),
      win32.join(dir, 'resources', 'dispatch-mcp.cjs'),
      () => {}
    )
    t.after(() => h.close())
    return h
  }
  const old = make('C:\\Downloads\\Tandem Desk')
  await old.change(true)
  old.close()
  const text = readFileSync(file, 'utf8')
  const recent = make('D:\\程序\\Agents CoWork', 'Agents CoWork')
  writeFileSync(file, text.replace('dispatch-mcp.cjs', 'other.cjs'))
  assert.equal(recent.info().mode, 'conflict')
  const markets = '\n[marketplaces.local]\nsource = "D:/plugins"\n'
  writeFileSync(file, old.legacy[2].replace('# <<< Tandem', markets + '# <<< Tandem'))
  assert.equal(recent.info().mode, 'upgrade')
  assert.equal((await recent.change(true)).mode, 'on')
  assert.equal(
    parse(readFileSync(file, 'utf8')).mcp_servers.tandem_dispatch.command,
    'D:\\程序\\Agents CoWork\\Agents CoWork.exe'
  )
  assert(readFileSync(file, 'utf8').endsWith(markets))
})

test('协作配置 · 恢复服务时只识别完整的原配置，不重写 Codex 追加的市场表', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'td-market-'))
  const file = join(root, 'config.toml')
  const host = new DispatchHost(file, join(root, 'dispatch.json'), '/test', '/script', () => {})
  t.after(() => {
    host.close()
    rmSync(root, { recursive: true, force: true })
  })
  await host.change(true)
  host.close()
  const extra = '\n[marketplaces.sample]\nsource_type = "local"\nsource = "/test"\n\n'
  const text = readFileSync(file, 'utf8').replace('# <<< Tandem', extra + '# <<< Tandem')
  writeFileSync(file, text.replace('"/script"', '"/other"'))
  assert.equal(host.info().mode, 'conflict')
  writeFileSync(file, text.replace('[marketplaces.sample]', '[mcp_servers.other]'))
  assert.equal(host.info().mode, 'conflict')
  writeFileSync(file, text)
  await host.ensureEnabled()
  assert.equal(host.info().mode, 'on')
  assert.equal(readFileSync(file, 'utf8'), text)
  await host.change(false)
  assert.equal(readFileSync(file, 'utf8'), extra)
})

test('Windows 手机服务 · 商店版新版 CLI、中文路径、拒绝共享盘和目录穿越', async () => {
  const store = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_2'
  const file = win32.join(store, 'app', 'resources', 'codex-cli', 'bin', 'codex.exe')
  assert.equal(
    await findWindowsCodex(
      env,
      (p) => p === file,
      async () => store
    ),
    file
  )
  assert.equal(windowsWorkspacePath('\\\\?\\' + local), local)
  assert.equal(windowsWorkspacePath('c:/Users/测试 名/AppData/Local/'), local)
  for (const invalid of [
    '\\\\server\\work',
    '\\\\?\\UNC\\server\\work',
    'C:\\',
    'C:\\\\',
    'C:repo',
    'c:/work/../outside',
    'C:\\work:data',
    'c:/work./test',
    '',
    null,
  ]) {
    assert.equal(windowsWorkspacePath(invalid), '')
  }
})
