import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { build } from 'esbuild'

const app = resolve('scripts/check-agent-a2a.mjs')
const python = existsSync('/opt/miniconda3/bin/python') ? '/opt/miniconda3/bin/python' : 'python3'
const missing = [python, 'openssl'].find(
  (bin) => spawnSync(bin, [bin === python ? '--version' : 'version']).error?.code === 'ENOENT'
)
const random = () => randomBytes(32).toString('base64url')
const prefix = '/' + random()
const root = 'https://calculator.example' + prefix
const plan = {
  cardUrl: root + '/.well-known/agent-card.json',
  endpoint: root + '/rpc',
  tenant: 'math',
  token: random(),
  retiredToken: random(),
  allowOnce: ['retired', 'direct', 'async', 'ask', 'supplement', 'cancel'],
}
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-public-a2a-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}
function file(dir, content, mode = 0o600) {
  const path = join(dir, random())
  writeFileSync(path, JSON.stringify(content), { mode })
  if (process.platform !== 'win32') {
    chmodSync(path, mode)
  }
  return openSync(path, 'r')
}
function execute(dir, script, value, args = ['--run'], mode) {
  const stdin = value && file(dir, value, mode)
  let result
  try {
    result = spawnSync(process.execPath, [script, ...args], {
      stdio: [stdin ?? 'ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      cwd: dir,
      timeout: 18000,
      env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir },
    })
  } finally {
    if (stdin !== undefined) {
      closeSync(stdin)
    }
  }
  assert.equal(result.error, undefined)
  const wire = result.stdout + result.stderr
  for (const secret of [prefix, 'calculator.example', plan.token, plan.retiredToken, '20 加多少']) {
    assert.ok(!wire.includes(secret), '验收脚本输出不得包含测试地址、正文或密钥')
  }
  return {
    code: result.status,
    rows: result.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((s) => JSON.parse(s)),
  }
}

test('验收脚本未显式开启、缺少逐条审批或使用非 HTTPS 时不发送', (t) => {
  const dir = temporary(t)
  assert.equal(execute(dir, app, undefined, []).code, 2)
  assert.equal(execute(dir, app, undefined, ['--run', '--other']).code, 2)
  for (const bad of [
    undefined,
    { ...plan, allowOnce: [] },
    { ...plan, cardUrl: 'http://127.0.0.1' },
    { ...plan, endpoint: 'https://other.example/rpc' },
  ]) {
    const result = execute(dir, app, bad)
    assert.equal(result.code, 1)
    assert.deepEqual(result.rows, [{ step: 'input', state: 'failed', methods: [] }])
  }
})

test(
  '专用 HTTPS 合成对端 · 绑定、过期凭据、逐条审批、查单、补充、取消和脱敏',
  {
    skip: process.platform === 'win32' || (missing && '缺少 ' + missing),
    timeout: 40000,
  },
  async (t) => {
    const dir = temporary(t)
    writeFileSync(
      join(dir, 'openssl.cnf'),
      [
        '[req]',
        'distinguished_name=dn',
        'prompt=no',
        'x509_extensions=ext',
        '[dn]',
        'CN=calculator.example',
        '[ext]',
        'subjectAltName=DNS:calculator.example',
      ].join('\n')
    )
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-config',
        'openssl.cnf',
        '-keyout',
        'key.pem',
        '-out',
        'cert.pem',
      ],
      { cwd: dir, stdio: 'ignore' }
    )
    const cert = join(dir, 'cert.pem')
    const fd = file(dir, {
      endpoint: plan.endpoint,
      token: plan.token,
      port: 0,
      loopback: true,
      cert,
      key: join(dir, 'key.pem'),
    })
    const child = spawn(python, ['-I', resolve('test/agent-public-a2a-peer.py')], {
      cwd: dir,
      stdio: [fd, 'pipe', 'pipe'],
      env: { HOME: dir, PATH: process.env.PATH, TMPDIR: dir },
    })
    closeSync(fd)
    const closed = once(child, 'close')
    t.after(async () => {
      child.kill()
      await closed
    })
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const ready = JSON.parse((await lines.next()).value)
    assert.ok(ready.ready && ready.tls)
    const outfile = join(dir, 'loop.cjs')
    const route = {
      hostname: '127.0.0.1',
      family: 4,
      port: ready.port,
      ca: readFileSync(cert, 'utf8'),
    }
    let replaced = false
    // 仅离线测试包替换拨号。手工入口没有加载测试代码、指定 CA 或覆盖目标解析的选项。
    await build({
      entryPoints: ['scripts/check-agent-a2a-flow.mjs'],
      bundle: true,
      platform: 'node',
      target: 'node22',
      outfile,
      footer: { js: 'module.exports.check()' },
      plugins: [
        {
          name: 'loopback',
          setup(b) {
            b.onLoad({ filter: /[/\\]agents[/\\]a2a[/\\]destination\.ts$/ }, () => {
              replaced = true
              return {
                contents:
                  'export async function resolveTarget() { return ' + JSON.stringify(route) + ' }',
              }
            })
          },
        },
      ],
    })
    assert.equal(replaced, true)
    const insecure = execute(dir, outfile, plan, ['--run'], 0o644)
    assert.equal(insecure.code, 1)
    assert.deepEqual(insecure.rows, [{ step: 'input', state: 'failed', methods: [] }])
    const direct = execute(dir, outfile, {
      ...plan,
      retiredToken: undefined,
      allowOnce: ['direct'],
    })
    assert.equal(direct.code, 0)
    assert.deepEqual(
      direct.rows.map((r) => r.step),
      ['binding', 'deny', 'direct', 'outbound-off', 'check']
    )
    const result = execute(dir, outfile, plan)
    t.diagnostic(JSON.stringify(result.rows))
    assert.equal(result.code, 0)
    assert.deepEqual(
      result.rows.map(({ step, state }) => [step, state]),
      [
        ['binding', 'pending'],
        ['deny', 'rejected'],
        ['retired', 'authRequired'],
        ['binding', 'pending'],
        ['direct', 'completed'],
        ['async', 'completed'],
        ['ask', 'inputRequired'],
        ['supplement', 'completed'],
        ['cancel', 'inputRequired'],
        ['cancel', 'cancelled'],
        ['outbound-off', 'rejected'],
        ['check', 'passed'],
      ]
    )
    assert.deepEqual(result.rows.find((r) => r.step === 'async').methods, [
      'SendMessage',
      'GetTask',
      'GetTask',
    ])
    assert.deepEqual(result.rows.find((r) => r.state === 'cancelled').methods, ['CancelTask'])
    for (const bad of [
      { ...plan, tenant: null },
      { ...plan, endpoint: root + '/unexpected' },
      {
        ...plan,
        cardUrl: plan.cardUrl.replace('calculator.', 'other.'),
        endpoint: plan.endpoint.replace('calculator.', 'other.'),
      },
    ]) {
      const failed = execute(dir, outfile, bad)
      assert.equal(failed.code, 1)
      assert.deepEqual(failed.rows, [{ step: 'discovery', state: 'failed', methods: [] }])
    }
    const denied = execute(dir, outfile, {
      ...plan,
      token: plan.retiredToken,
      retiredToken: undefined,
      allowOnce: ['direct'],
    })
    assert.equal(denied.code, 1)
    assert.equal(denied.rows.at(-1).state, 'failed')
    child.kill()
    await closed
    const ops = []
    for await (const line of lines) {
      assert.ok(
        ![plan.token, plan.retiredToken, prefix, 'calculator.example'].some((s) => line.includes(s))
      )
      const entry = JSON.parse(line)
      if (entry.operation !== 'card') {
        ops.push(entry.operation)
      }
    }
    assert.deepEqual(ops, [
      'SendMessage',
      'authentication',
      'SendMessage',
      'SendMessage',
      'GetTask',
      'GetTask',
      'SendMessage',
      'SendMessage',
      'SendMessage',
      'CancelTask',
      'authentication',
    ])
  }
)
