import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'

const bundle = await build({
  stdin: {
    contents:
      "export * from './src/pwa/windows-phone';export * from './src/pwa/phone-service';export { CodexProxy } from './src/codex-network';export { windowsEnvironment } from './src/windows-codex'",
    resolveDir: process.cwd(),
  },
  write: false,
  platform: 'node',
  format: 'cjs',
  bundle: true,
  plugins: [
    {
      name: 'isolated-windows',
      setup(build) {
        build.onResolve({ filter: /windows-(codex|dsh)$/ }, (args) => {
          if (args.importer.endsWith('windows-phone.ts')) {
            return { path: args.path, namespace: 'test' }
          }
        })
        build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
          contents:
            "export async function windowsServer(){return ''} export async function windowsDsh(getNetwork){return { getNetwork }}",
        }))
      },
    },
  ],
})
const mod = { exports: {} }
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(
  mod,
  mod.exports,
  createRequire(import.meta.url)
)
const { WindowsPhone, openPhoneService } = mod.exports

test('Windows 手机配对 · 手动启用、并发去重、重启恢复授权、解密失败不替换身份、解绑', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-win-phone-'))
  const file = join(dir, 'identity.dat')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(text).reverse(),
    decryptString: (bytes) => bytes.reverse().toString(),
  }
  const id = 'a'.repeat(64),
    fingerprint = 'b'.repeat(64)
  const dsh = {
    catalog: {
      list: async () => ({
        owner: 'local',
        projects: [
          {
            id: 'dsh:one',
            name: '样例',
            roots: ['C:\\Users\\test\\work\\demo'],
            fingerprint,
          },
        ],
      }),
    },
  }
  let current,
    opens = 0,
    online = true
  const make = (vault = storage) => {
    const phone = new WindowsPhone(
      dir,
      () => dir,
      vault,
      async (binary, home, _, load, save) => {
        opens++
        current = await openPhoneService(binary, home, dsh, load, save, true)
        current.registry.sync = async () => online
        return current
      }
    )
    t.after(() => phone.close())
    return phone
  }
  const first = make()
  assert.deepEqual(await first.read(), { error: 'unconfigured' })
  assert.equal(await first.start(), false)
  assert.deepEqual(await Promise.all([first.start(true), first.start(true)]), [true, true])
  assert.equal(opens, 1)
  const invite = await first.invite(false)
  assert.match(invite.code, /^\d{8}$/)
  online = false
  await assert.rejects(first.invite(true))
  online = true
  const boundAt = Date.now()
  current.link.set([{ id, account: '123', kind: 'Android', boundAt }])
  const initial = await first.read()
  assert.equal(initial.dshWorkspaces[0].directoryHint, 'work/demo')
  assert.equal(initial.devices[0].dsh, undefined)
  assert.equal(initial.secret, undefined)
  const next = { read: [fingerprint], remote: [fingerprint] }
  assert.equal(
    await first.decide({ action: 'dsh', id, boundAt, previous: { read: [], remote: [] }, next }),
    true
  )
  first.close()
  const bytes = readFileSync(file)
  assert(!bytes.includes('secret'))
  const locked = make({
    ...storage,
    decryptString() {
      throw Error('unavailable')
    },
  })
  assert.equal(await locked.start(true), false)
  assert.deepEqual(await locked.read(), { error: 'offline' })
  assert.deepEqual(readFileSync(file), bytes)
  locked.close()
  const restored = make()
  assert.equal(await restored.start(), true)
  assert.equal((await restored.invite(false)).label, invite.label)
  assert.deepEqual((await restored.read()).devices[0].dsh, next)
  assert.equal(await restored.decide({ action: 'revoke', id, boundAt: boundAt - 1 }), false)
  assert.equal(await restored.decide({ action: 'revoke', id, boundAt }), true)
  restored.close()
  const final = make()
  assert.equal(await final.start(), true)
  assert.deepEqual((await final.read()).devices, [])
})

test('Windows 手机服务 · 将系统代理解析传给任务，端口变更无需重启，不传递其他环境变量', async (t) => {
  const { CodexProxy, windowsEnvironment } = mod.exports
  const dir = mkdtempSync(join(tmpdir(), 'cowork-win-proxy-'))
  const env = { SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\demo', SECRET: 'hidden' }
  let route = 'PROXY 127.0.0.1:7897'
  const proxy = new CodexProxy(dir, dir, async () => route, env)
  let spawnEnv, dshNetwork
  let dshPort = 7898
  const phone = new WindowsPhone(
    dir,
    () => dir,
    {},
    async (_binary, home, dsh, _load, _save, check, getNetwork) => {
      assert.equal(check, false)
      dshNetwork = dsh.getNetwork
      spawnEnv = async () => ({ ...windowsEnvironment(env, home, 'temp'), ...(await getNetwork()) })
      return { close() {} }
    },
    proxy.network,
    async () => ({ HTTPS_PROXY: 'http://localhost:' + dshPort })
  )
  t.after(() => {
    phone.close()
    rmSync(dir, { recursive: true, force: true })
  })
  assert.equal(await phone.start(true), true)
  const first = await spawnEnv()
  assert.equal(first.HTTPS_PROXY, 'http://127.0.0.1:7897')
  assert.equal((await dshNetwork()).HTTPS_PROXY, 'http://localhost:7898')
  assert.equal(first.SECRET, undefined)
  route = 'PROXY localhost:8888; DIRECT'
  assert.equal((await spawnEnv()).HTTPS_PROXY, 'http://localhost:8888')
  route = 'DIRECT'
  dshPort = 9999
  assert.equal((await spawnEnv()).HTTPS_PROXY, undefined)
  assert.equal((await dshNetwork()).HTTPS_PROXY, 'http://localhost:9999')
})
