// 使用 esbuild 打包后在 Windows 以 Node 24+ 运行。只允许系统临时目录内的模拟凭据和回环模型。
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { windowsDsh } from '../src/windows-dsh'
import { browseDsh } from '../src/dsh-browser'
import { dshGroup } from '../src/dsh-group'
import { Automatic } from '../src/automatic'
import { dshModel } from './dsh-model.mjs'

async function main() {
  assert.equal(process.platform, 'win32')
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cowork-win-dsh-')))
  const home = join(root, '本机 配置')
  process.env.DSH_HOME = home
  const cwd = join(root, '测试项目 A&B')
  mkdirSync(cwd)
  const write = (file_path) => ({ name: 'write', input: { file_path, content: '验证通过' } })
  const model = await dshModel(home, [
    write('同意.txt'),
    'APPROVED_OK',
    write('拒绝.txt'),
    'DENIED_OK',
    write('../outside.txt'),
    write('file.txt:stream'),
    write('NUL.txt'),
    'BLOCKED_OK',
  ])
  try {
    mkdirSync(join(home, 'storages'))
    writeFileSync(
      join(home, 'storages', 'workspace.json'),
      JSON.stringify({
        unit: { name: 'workspace', version: 2 },
        global: { initialized: true, workspaceIds: ['local'], archivedSessionIds: [] },
        tables: {
          workspaces: {
            local: {
              path: cwd.replaceAll('\\', '/').replace(/^C:/, 'c:'),
              title: '测试',
              sessionIds: [],
            },
          },
        },
      })
    )
    const runtime = await windowsDsh()
    console.log('verified official Harness')
    const list = await runtime.catalog.list()
    assert.equal(list.projects[0].roots[0], cwd)
    const fingerprint = list.projects[0].fingerprint
    const approvals = []
    const resolve = async () => runtime
    const run = dshGroup(resolve, async (device, path, req) => {
      assert.equal(path, cwd)
      approvals.push(req.detail)
      return req.detail.includes('同意.txt')
    })
    const invoke = (q) =>
      run(q).catch((e) => {
        console.error('SDK failed', e, model.requests.length)
        throw e
      })
    const worker = new Automatic(
      () => assert.fail('Codex'),
      () => ({ root: cwd, local: true, dshFingerprint: fingerprint }),
      () => {},
      undefined,
      undefined,
      undefined,
      invoke
    )
    const room = 'c'.repeat(32)
    for (const [i, expected] of ['APPROVED_OK', 'DENIED_OK', 'BLOCKED_OK'].entries()) {
      const result = await worker.enqueue({
        room,
        id: String(i).repeat(32),
        project: 'test',
        device: '01234567',
        text: '请按要求写入文件 ' + i,
      })
      console.log('group result', result, approvals.length)
      assert.equal(result.kind, 'result')
      assert.ok(result.text.includes(expected))
    }
    assert.equal(readFileSync(join(cwd, '同意.txt'), 'utf8'), '验证通过')
    assert.equal(existsSync(join(cwd, '拒绝.txt')), false)
    assert.equal(existsSync(join(root, 'outside.txt')), false)
    assert.equal(approvals.length, 2)
    const browse = (query) => browseDsh({ room, ...query }, 'local-test', resolve)
    const project = (await browse({ action: 'projects' })).projects[0].id
    const { threads } = await browse({ action: 'threads', project })
    assert.equal(threads.length, 3)
    const answers = []
    for (const thread of threads) {
      const page = await browse({ action: 'history', project, thread: thread.id })
      assert.equal(page.kind, 'history')
      answers.push(page.messages.at(-1).text)
    }
    assert.deepEqual(answers.sort(), ['APPROVED_OK', 'BLOCKED_OK', 'DENIED_OK'])
    console.log(
      'PASS Windows DSH: approvals, denial, file boundaries, isolated group results, local history'
    )
  } finally {
    model.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
