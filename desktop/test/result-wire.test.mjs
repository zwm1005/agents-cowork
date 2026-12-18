import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { escaped } from './request-sample.mjs'
const out = await build({
  stdin: {
    contents:
      "export * from './src/result-wire';export {frame} from './src/protocol';export {modelQuestion} from './src/question'",
    resolveDir: process.cwd(),
  },
  platform: 'node',
  format: 'esm',
  bundle: true,
  write: false,
})
const { frame, sendTask, sendResult, ResultReader, modelQuestion } = await import(
  'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].contents).toString('base64')
)
const id = '1'.repeat(32),
  project = 'orders-demo'
const message = {
  type: 'task',
  project,
  id,
  text: escaped + '\n' + '测试日志'.repeat(800),
  image: 'data:image/png;base64,' + 'AAAA'.repeat(220000),
}
const reply = {
  type: 'result',
  project,
  id,
  text: '中'.repeat(2399) + '😃\n项目/src/code.ts\n123 × 456 = 56088\n' + '长段文字'.repeat(6000),
}
function packets(m, extended = true) {
  const lines = []
  const send = m.type === 'task' ? sendTask : sendResult
  send(frame.parse(m), extended, (line) => {
    assert(line.length <= 16000)
    lines.push(JSON.parse(line))
  })
  return lines
}
test('截图、长私信、跨分片表情与长回复仅完整投递一次', () => {
  for (const m of [
    message,
    reply,
    { ...message, text: '短私信', image: 'data:image/png;base64,AAAA' },
  ]) {
    const reader = new ResultReader()
    const parts = packets(m)
    assert.deepEqual(parts.map((p) => reader.read(p, project, true)).filter(Boolean), [m])
  }
})
test('不会将附件、长私信发给旧端，普通消息保持兼容，长回答标注预览', () => {
  assert.throws(() => packets(message, false), /upgrade-peer/)
  const short = { type: 'task', project, id, text: '请帮我检查' }
  assert.deepEqual(packets(short, false), [short])
  const [p] = packets(reply, false)
  assert(p.text.length <= 2400)
  assert.match(p.text, /预览/)
})
test('拒绝乱序、错号、跨群、超长和非图片附件', () => {
  const [first, second] = packets(message)
  for (const bad of [
    { ...second, id: '2'.repeat(32) },
    { ...second, project: 'abc' },
    first,
    { ...second, type: 'result-part' },
    { ...second, total: 9999999 },
  ]) {
    const reader = new ResultReader()
    reader.read(first, project, true)
    assert.throws(() => reader.read(bad, project, true))
  }
  assert.throws(() => new ResultReader().read(first, project, false))
  for (const image of [
    'file:///tmp/path',
    'https://example.invalid/img',
    'data:image/svg+xml;base64,AAAA',
  ]) {
    assert(!frame.safeParse({ ...message, image }).success)
  }
})
test('保留两条粘连请求的结构与同一订单，凭据值按出现顺序替换', () => {
  const text = modelQuestion(escaped)
  assert.match(text, /repeatedPayOrder\.xhtml/)
  assert.match(text, /cancelOrder\.xhtml/)
  assert.match(text, /action=commit/)
  assert.equal(text.match(/tradeNo=/g).length, 2)
  assert.equal(text.match(/凭据/g).length, 2)
  assert(!text.includes('example-session-'))
  assert.equal(
    modelQuestion('mpsessid: alpha\nmpsessid: beta\nmpsessid: alpha'),
    'mpsessid: [凭据1]\nmpsessid: [凭据2]\nmpsessid: [凭据1]'
  )
})
