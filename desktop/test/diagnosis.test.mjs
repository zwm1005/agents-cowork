import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { buildSync } from 'esbuild'

const folder = mkdtempSync(join(tmpdir(), 'cowork-diagnosis-'))
after(() => rmSync(folder, { recursive: true, force: true }))
const outfile = join(folder, 'diagnosis.cjs')
buildSync({
  stdin: {
    contents: "export * from './src/diagnosis'; export { Link } from './src/link'",
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile,
})
const { connectionSummary, checkRooms, Link } = createRequire(import.meta.url)(outfile)
const available = { status: 'available', message: '已取得中继地址' }
const unavailable = { status: 'failed', message: '未取得中继地址' }
const absent = { status: 'unconfigured', message: '未配置中继' }
const room = (connected, ...kinds) => ({
  check: { connected, routes: kinds.map((kind) => ({ name: '小林', kind })) },
})
const direct = room(true, 'direct')
const relay = room(true, 'relay')
const down = room(false, 'offline')

test('没有在线群时只说明基础连接，未配置可选中继不算异常', () => {
  assert.deepEqual(connectionSummary([], available, false), { tone: 'ok', title: '基础连接正常' })
  assert.equal(connectionSummary([], absent, false).tone, 'idle')
  assert.equal(connectionSummary([], unavailable, false).tone, 'error')
})

test('官方服务空群诊断检查信令，自动模式允许无备用中继，强制中继必须可用', () => {
  assert.equal(connectionSummary([], available, false, false).tone, 'error')
  assert.equal(connectionSummary([], unavailable, false, true).tone, 'ok')
  assert.equal(connectionSummary([], absent, false, true).tone, 'ok')
  assert.equal(connectionSummary([], unavailable, true, true).tone, 'error')
  assert.equal(connectionSummary([], available, true, true).tone, 'ok')
})

test('多群混合线路、暂时读不到线路类型、离线成员均不报故障', () => {
  const rooms = [direct, relay, room(true, 'unknown', 'offline'), room(true)]
  assert.deepEqual(connectionSummary(rooms, available, false), { tone: 'ok', title: '连接正常' })
  assert.equal(connectionSummary([direct], unavailable, false).tone, 'ok')
  assert.equal(connectionSummary([direct], absent, false).tone, 'ok')
})

test('后台群信令断线或成员未连通不被当前群和中继探测成功掩盖', () => {
  for (const other of [down, room(true, 'pending'), { check: undefined }]) {
    assert.deepEqual(connectionSummary([other, direct], available, false), {
      tone: 'limited',
      title: '部分连接异常',
    })
  }
  assert.equal(connectionSummary([down, down], available, false).tone, 'error')
  assert.equal(connectionSummary([room(false, 'relay')], available, false).tone, 'limited')
  assert.equal(connectionSummary([{ check: undefined }], available, false).tone, 'idle')
})

test('仅中继模式无法新建线路时，区分是否存在仍可工作的通道', () => {
  assert.equal(connectionSummary([relay], unavailable, true).tone, 'limited')
  assert.equal(connectionSummary([room(true)], unavailable, true).tone, 'error')
  assert.equal(connectionSummary([room(true)], absent, true).tone, 'error')
})

test('统计同名群各自的连接和待送达任务，排除被关闭或替换的群，单群读取失败不阻断其他群', async () => {
  const runtime = (result) => ({
    closed: false,
    group: { displayTitle: '协作群', diagnostics: async () => result.check },
    items: [
      { type: 'task', mine: true },
      { type: 'task', mine: true, ack: true },
      { type: 'chat' },
    ],
  })
  const rooms = new Map([
    ['A', runtime(direct)],
    ['B', runtime(relay)],
    ['C', runtime(down)],
    ['D', runtime(down)],
    ['E', runtime(null)],
    ['F', { ...runtime(down), closed: true }],
  ])
  const checking = checkRooms(rooms)
  rooms.get('C').closed = true
  rooms.set('D', runtime(direct))
  const { groups, pending } = await checking
  assert.deepEqual(
    groups.map((g) => [g.id, g.check?.routes[0].kind]),
    [
      ['A', 'direct'],
      ['B', 'relay'],
      ['E', undefined],
    ]
  )
  assert.equal(pending.length, 3)
})

test('只按实际选中的候选对识别线路，任一端使用中继都算中继，缺少数据不猜直连', async () => {
  const stats = new Map([
    ['transport', { type: 'transport', selectedCandidatePairId: 'selected' }],
    [
      'old',
      { type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'fallback' },
    ],
    ['fallback', { candidateType: 'relay' }],
    [
      'selected',
      {
        type: 'candidate-pair',
        localCandidateId: 'local',
        remoteCandidateId: 'remote',
        currentRoundTripTime: 0.0276,
      },
    ],
    ['local', { candidateType: 'host' }],
    ['remote', { candidateType: 'srflx' }],
  ])
  const route = () => Link.prototype.routeInfo.call({ pc: { getStats: async () => stats } })
  assert.deepEqual(await route(), { kind: 'direct', rttMs: 28 })
  stats.delete('remote')
  assert.equal((await route()).kind, 'unknown')
  stats.set('remote', { candidateType: 'relay' })
  assert.equal((await route()).kind, 'relay')
  stats.delete('transport')
  assert.equal((await route()).kind, 'relay')
  stats.clear()
  assert.deepEqual(await route(), { kind: 'unknown' })
})
