import test from 'node:test'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'

const out = await build({
  stdin: {
    contents:
      "export * from './src/codex-network';export * from './src/proxy-address';export * from './src/pwa/mac-network'",
    resolveDir: process.cwd(),
  },
  platform: 'node',
  format: 'esm',
  bundle: true,
  write: false,
})
const {
  codexNetwork,
  automaticProgramProxy,
  CodexProxy,
  DshProxy,
  proxyAddress,
  proxyChoice,
  withoutProxy,
  macSystemProxy,
  serveDesktopNetwork,
} = await import(
  'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].contents).toString('base64')
)
function directory(t) {
  const folder = mkdtempSync(join(tmpdir(), '同事 Codex-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  return folder
}

test('代理 · 每台设备优先使用自己的 Codex 用户配置，变更后重新读取，只传递代理变量', async (t) => {
  const a = directory(t)
  const b = directory(t)
  const env = {
    HTTPS_PROXY: 'http://other.invalid:1234',
    ALL_PROXY: 'socks5://other.invalid:9999',
    SECRET: 'not-used',
  }
  const system = async () => {
    throw new Error('不应查询系统代理')
  }
  writeFileSync(
    join(a, '.env'),
    'export HTTPS_PROXY="http://one.invalid:18080"\nNO_PROXY="internal.invalid,localhost"\nSECRET=hidden\n'
  )
  writeFileSync(
    join(b, '.env'),
    'https_proxy=http://two.invalid:9090\nall_proxy=socks5://two.invalid:1080\n'
  )
  assert.deepEqual(await codexNetwork(a, env, system), {
    HTTPS_PROXY: 'http://one.invalid:18080',
    NO_PROXY: 'internal.invalid,localhost',
  })
  const second = await codexNetwork(b, env, system)
  assert.equal(second.HTTPS_PROXY, 'http://two.invalid:9090')
  assert.equal(second.ALL_PROXY, 'socks5://two.invalid:1080')
  assert.equal(second.SECRET, undefined)
  writeFileSync(join(a, '.env'), 'HTTPS_PROXY=http://changed.invalid:3128\n')
  assert.equal((await codexNetwork(a, env, system)).HTTPS_PROXY, 'http://changed.invalid:3128')
  assert.equal((await codexNetwork(b, env, system)).HTTPS_PROXY, second.HTTPS_PROXY)
})

test('代理 · 无专用配置时沿用本机环境和系统代理，尊重直连和本机服务', async (t) => {
  const home = directory(t)
  let calls = 0
  const resolve = async (url) => {
    calls++
    assert.equal(url, 'https://model.invalid/v1')
    return 'PROXY proxy.invalid:8090; DIRECT'
  }
  const explicit = await codexNetwork(home, { https_proxy: 'http://env.invalid:8001' }, resolve)
  assert.equal(explicit.HTTPS_PROXY, 'http://env.invalid:8001')
  assert.equal(
    (await codexNetwork(home, {}, resolve, 'http://127.0.0.1:8888')).HTTPS_PROXY,
    undefined
  )
  assert.equal((await codexNetwork(home, {}, async () => 'DIRECT')).HTTPS_PROXY, undefined)
  assert.equal(
    (await codexNetwork(home, {}, resolve, 'https://user:pass@model.invalid/v1?test=1'))
      .HTTPS_PROXY,
    'http://proxy.invalid:8090'
  )
  assert.equal(calls, 1)
  writeFileSync(join(home, '.env'), 'NO_PROXY=*\n')
  assert.equal((await codexNetwork(home, {}, resolve)).HTTPS_PROXY, undefined)
  assert.equal(calls, 1)
})

test('本机代理 · 自动检测按 Codex 用户配置、环境、系统选择，模型地址脱敏，重新读取路由', async (t) => {
  const home = directory(t)
  const endpoints = []
  let route = 'PROXY 127.0.0.1:9010; DIRECT'
  const env = { http_proxy: 'http://127.0.0.1:3128', PASSWORD: 'not-used' }
  const proxy = new CodexProxy(
    home,
    home,
    async (target) => {
      endpoints.push(target)
      return route
    },
    env
  )
  const config = join(home, 'config.toml')
  const model =
    'model_provider="test"\n[model_providers.test]\nbase_url="https://u:secret@model.invalid/v1?key=test#part"\n'
  writeFileSync(
    config,
    model + '[shell_environment_policy.set]\nHTTPS_PROXY="http://127.0.0.1:3129"\nSECRET="never"\n'
  )
  const file = join(home, '.env')
  writeFileSync(file, 'HTTPS_PROXY="http://user:secret@proxy.invalid:9000"\nPRIVATE=1234\n')
  assert.deepEqual(await proxy.inspect(), {
    enabled: true,
    source: 'codex',
    address: 'http://proxy.invalid:9000',
  })
  assert.deepEqual(await proxy.network(), {
    HTTPS_PROXY: 'http://user:secret@proxy.invalid:9000',
    NO_PROXY: 'localhost,127.0.0.1,::1',
  })
  rmSync(file)
  assert.equal((await proxy.inspect()).source, 'codex')
  assert.equal((await proxy.network()).HTTPS_PROXY, 'http://127.0.0.1:3129')
  writeFileSync(config, model)
  assert.deepEqual(await proxy.inspect(), {
    enabled: true,
    source: 'environment',
    address: 'http://127.0.0.1:3128',
  })
  assert.equal((await proxy.network()).HTTPS_PROXY, env.http_proxy)
  assert.equal(endpoints.length, 0)
  delete env.http_proxy
  assert.deepEqual(await proxy.inspect(), {
    enabled: true,
    source: 'system',
    address: 'http://127.0.0.1:9010',
  })
  route = 'SOCKS5 [::1]:9011; DIRECT'
  assert.equal((await proxy.network()).HTTPS_PROXY, 'socks5h://[::1]:9011')
  route = 'DIRECT; PROXY 127.0.0.1:7890'
  assert.deepEqual(await proxy.inspect(), { enabled: false, source: 'direct', address: '' })
  assert.deepEqual(endpoints, Array(3).fill('https://model.invalid/v1'))
  route = 'PROXY 127.0.0.1:65536'
  assert.equal((await proxy.inspect()).source, 'unavailable')
  await assert.rejects(proxy.network())
  writeFileSync(file, 'HTTPS_PROXY=\n')
  assert.equal((await proxy.inspect()).enabled, false)
  writeFileSync(file, 'HTTPS_PROXY=7898\n')
  assert.equal((await proxy.network()).HTTPS_PROXY, 'http://127.0.0.1:7898')
  writeFileSync(file, 'NO_PROXY=*\nALL_PROXY=http://127.0.0.1:7000\n')
  assert.equal((await proxy.inspect()).enabled, false)
})

test('本机代理 · 持久化关闭和手动覆盖不会被用户 .env 或遗留小写变量覆盖', async (t) => {
  const home = directory(t)
  const inherited = {
    HTTPS_PROXY: 'http://old:3128',
    https_proxy: 'http://other:9090',
    All_Proxy: 'http://ignored:9091',
    no_proxy: '*',
    PATH: 'bin',
  }
  const proxy = new CodexProxy(home, home, async () => 'DIRECT', inherited)
  writeFileSync(join(home, '.env'), 'all_proxy=http://user:password@local:9123\n')
  const save = (value) => writeFileSync(proxy.file, JSON.stringify(proxyChoice(value)))
  save({ mode: 'off', secret: 'discard' })
  assert.deepEqual(await proxy.inspect(), {
    enabled: false,
    source: 'codex',
    address: 'http://local:9123',
  })
  assert.equal((await proxy.inspect(true)).enabled, true)
  const env = { ...withoutProxy(inherited), ...(await proxy.network()) }
  assert.equal(env.PATH, 'bin')
  assert.equal(env.All_Proxy, undefined)
  for (const key of ['https_proxy', 'http_proxy', 'all_proxy', 'no_proxy']) {
    assert.equal(env[key], key === 'no_proxy' ? '*' : '')
    assert.equal(env[key], env[key.toUpperCase()])
  }
  save({ mode: 'manual', address: '7890' })
  const manual = await proxy.network()
  assert.equal(manual.HTTPS_PROXY, 'http://127.0.0.1:7890')
  assert.equal(manual.http_proxy, manual.HTTPS_PROXY)
  assert.equal(manual.ALL_PROXY, manual.HTTPS_PROXY)
  assert.equal(manual.NO_PROXY, 'localhost,127.0.0.1,::1')
  save({ mode: 'auto' })
  assert.equal((await proxy.network()).ALL_PROXY, 'http://user:password@local:9123')
})

test('Agent 网络代理 · 旧版设置只用于 Codex，DeepSeek 默认直连且独立检测和保存', async (t) => {
  const dir = directory(t)
  const codexHome = directory(t)
  const dshHome = directory(t)
  const calls = []
  const system = async (url) => {
    calls.push(url)
    return 'PROXY localhost:8080'
  }
  const codex = new CodexProxy(dir, codexHome, system, {})
  const dsh = new DshProxy(dir, dshHome, system, {})
  writeFileSync(join(dir, 'codex-proxy.json'), JSON.stringify({ mode: 'manual', address: '7878' }))
  writeFileSync(join(codexHome, '.env'), 'HTTPS_PROXY=http://codex:private@one.invalid:8888\n')
  assert.equal((await codex.network()).HTTPS_PROXY, 'http://127.0.0.1:7878')
  assert.equal((await dsh.network()).NO_PROXY, '*')
  assert.deepEqual(calls, [])
  assert.deepEqual(await dsh.inspect(), {
    enabled: false,
    source: 'system',
    address: 'http://localhost:8080',
  })
  assert.deepEqual(calls, ['https://api.deepseek.com/anthropic/v1/messages'])
  writeFileSync(dsh.file, JSON.stringify({ mode: 'auto' }))
  writeFileSync(join(dshHome, 'config.toml'), 'malformed = ')
  writeFileSync(
    join(dshHome, '.env'),
    'DEEPSEEK_BASE_URL=https://secret:key@model.invalid/v1?token=secret\n'
  )
  assert.equal((await dsh.network()).HTTPS_PROXY, 'http://localhost:8080')
  assert.equal(calls.at(-1), 'https://model.invalid/v1')
  writeFileSync(
    join(dshHome, '.env'),
    'HTTPS_PROXY=http://dsh:secret@two.invalid:9001\nPRIVATE=ignored\n'
  )
  assert.deepEqual(await dsh.inspect(), {
    enabled: true,
    source: 'dsh',
    address: 'http://two.invalid:9001',
  })
  assert.deepEqual(await dsh.network(), {
    HTTPS_PROXY: 'http://dsh:secret@two.invalid:9001',
    NO_PROXY: 'localhost,127.0.0.1,::1',
  })
  writeFileSync(codex.file, JSON.stringify({ mode: 'off' }))
  assert.equal((await codex.network()).HTTPS_PROXY, '')
  assert.equal((await dsh.network()).HTTPS_PROXY, 'http://dsh:secret@two.invalid:9001')
  writeFileSync(dsh.file, JSON.stringify({ mode: 'off' }))
  assert.equal((await dsh.network()).https_proxy, '')
  assert.throws(() => proxyChoice({ mode: 'manual', address: 'socks4://proxy:1080' }, 'dsh'))
})

test('本机代理 · 手动地址只允许主机加端口，拒绝账号、路径、越界端口和换行注入', () => {
  assert.equal(proxyAddress(' 7897 '), 'http://127.0.0.1:7897')
  assert.equal(proxyAddress('HTTPS://localhost:443/'), 'https://localhost:443')
  assert.equal(proxyAddress('socks5://[::1]:1080'), 'socks5://[::1]:1080')
  assert.equal(proxyAddress('lan.invalid:8000'), 'http://lan.invalid:8000')
  for (const address of [
    '0',
    '66000',
    '-1',
    '127.0.0.1',
    'proxy:1\nSECRET=bad',
    'https://user:pass@host:9876',
    'http://host:80/file',
    'http://host:1080?key=abc',
    'file://test:12',
    'a b:8123',
  ]) {
    assert.equal(proxyAddress(address), undefined, address)
    assert.throws(() => proxyChoice({ mode: 'manual', address }))
  }
  assert.throws(() => proxyChoice({ mode: 'foo' }))
})

test(
  'Mac 独立手机服务 · 系统路由读取只返回静态代理或直连',
  { skip: process.platform !== 'darwin' },
  async () => {
    const route = await macSystemProxy('https://localhost/')
    assert.match(route, /^(DIRECT|(PROXY|SOCKS5) \S+:\d+)$/)
  }
)

test(
  'Mac 托管手机服务 · 并发请求按各自编号返回系统路由，解析失败不回退到直连',
  { timeout: 10000 },
  async (t) => {
    const home = directory(t)
    const entry = join(home, 'client.mjs')
    writeFileSync(join(home, 'network.mjs'), out.outputFiles[0].contents)
    writeFileSync(
      entry,
      `
    import { desktopNetwork } from './network.mjs'
    const replies = await Promise.all([
      desktopNetwork('codex'), desktopNetwork('codex'), desktopNetwork('codex').catch(() => 'failed'),
      desktopNetwork('dsh'), desktopNetwork('other').catch(() => 'rejected')
    ])
    process.send({ replies })
    process.disconnect()
  `
    )
    const client = fork(entry, [], { execArgv: [], env: {}, silent: true })
    t.after(() => client.kill())
    let n = 0
    const proxy = new CodexProxy(
      home,
      home,
      async () => {
        const call = ++n
        if (call === 1) {
          await new Promise((resolve) => setTimeout(resolve, 60))
        }
        if (call === 3) {
          throw Error('test failure')
        }
        return 'PROXY localhost:' + (8100 + call)
      },
      {}
    )
    const dsh = new DshProxy(home, home, async () => 'PROXY localhost:9999', {})
    serveDesktopNetwork(client, { codex: proxy.network, dsh: dsh.network })
    let result
    client.on('message', (message) => {
      if (message.replies) {
        result = message.replies
      }
    })
    const [code] = await once(client, 'exit')
    assert.equal(code, 0)
    assert.equal(result[0].HTTPS_PROXY, 'http://localhost:8101')
    assert.equal(result[1].HTTPS_PROXY, 'http://localhost:8102')
    assert.equal(result[2], 'failed')
    assert.equal(result[3].NO_PROXY, '*')
    assert.equal(result[3].HTTPS_PROXY, '')
    assert.equal(result[4], 'rejected')
  }
)

test('独立程序自动检测只使用环境或目标站的系统代理，拒绝认证信息和不支持的协议', async () => {
  const seen = []
  const resolve = async (target) => {
    seen.push(target)
    return 'PROXY localhost:8123; DIRECT'
  }
  assert.deepEqual(
    await automaticProgramProxy({ https_proxy: '7897', ANTHROPIC_API_KEY: 'hidden' }, resolve),
    { HTTPS_PROXY: 'http://127.0.0.1:7897' }
  )
  assert.deepEqual(await automaticProgramProxy({ NO_PROXY: '*' }, resolve), { NO_PROXY: '*' })
  assert.deepEqual(await automaticProgramProxy({}, resolve, 'http://localhost:3456/path'), {
    NO_PROXY: '*',
  })
  assert.deepEqual(
    await automaticProgramProxy(
      {},
      resolve,
      'https://user:secret@model.invalid:8443/api?token=example#id'
    ),
    { HTTPS_PROXY: 'http://localhost:8123' }
  )
  assert.deepEqual(seen, ['https://model.invalid:8443/'])
  await assert.rejects(automaticProgramProxy({ HTTP_PROXY: 'http://user:secret@host:80' }, resolve))
  await assert.rejects(automaticProgramProxy({}, async () => 'SOCKS5 localhost:9090; DIRECT'))
  await assert.rejects(automaticProgramProxy({}, async () => 'INVALID; DIRECT'))
})
