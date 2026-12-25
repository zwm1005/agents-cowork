import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { buildSync } from 'esbuild'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const bundle = buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: `export * from './src/avatars'
      export { PublicMessage } from './src/forum/picker'`,
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  external: ['react', 'react-dom'],
  loader: { '.css': 'empty' },
})
const loaded = { exports: {} }
new Function('module', 'require', bundle.outputFiles[0].text)(
  loaded,
  createRequire(import.meta.url)
)
const { GroupAvatar, AgentAvatar, PublicMessage } = loaded.exports
const render = (component, props) => renderToStaticMarkup(createElement(component, props))

test('群头像只取决于群号和群类型，群名和昵称不影响外观', () => {
  const room = { id: 'a'.repeat(32), title: '设计组', name: '小林' }
  const original = render(GroupAvatar, { room })
  assert.equal(render(GroupAvatar, { room: { ...room, title: '产品组', name: '小周' } }), original)
  assert.notEqual(render(GroupAvatar, { room: { ...room, personal: true } }), original)
  assert.notEqual(render(GroupAvatar, { room: { ...room, id: 'b'.repeat(32) } }), original)
})

test('默认机器人按名称生成，兼容未设置头像的旧 Agent 和自选表情', () => {
  const face = render(AgentAvatar, { name: '文档助手' })
  assert.match(face, /<svg/)
  assert.equal(render(AgentAvatar, { name: ' 文档助手 ', portrait: '🤖' }), face)
  assert.notEqual(render(AgentAvatar, { name: '数据分析' }), face)
  const custom = render(AgentAvatar, { name: '文档助手', portrait: '🐼' })
  assert.match(custom, /🐼/)
  assert.doesNotMatch(custom, /<svg/)
})

test('历史答复按设备和引用匹配头像，离线时使用原问题里的 Agent 名称', () => {
  const target = { name: '数据分析', device: 'AAAABBBB', ref: 'c'.repeat(32) }
  const question = { kind: 'question', id: 'q', by: 'CCCCDDDD', text: '进度如何', to: [target] }
  const post = {
    kind: 'answer',
    id: 'a',
    question: question.id,
    sender: question.by,
    by: target.device,
    ref: target.ref,
    text: '已完成',
    at: 1,
  }
  const answer = (agents) =>
    render(PublicMessage, {
      post,
      state: { self: question.by, posts: [post], originals: [question], agents },
      label: () => '小林',
    })
  const other = [
    { ...target, ref: 'd'.repeat(32), avatar: '🐳' },
    { ...target, device: '12345678', avatar: '🦊' },
  ]
  const offline = answer(other)
  assert.ok(offline.includes(render(AgentAvatar, { name: target.name })))
  assert.doesNotMatch(offline, /🐳|🦊/)
  assert.match(answer([...other, { ...target, avatar: '🐼' }]), /🐼/)
})
