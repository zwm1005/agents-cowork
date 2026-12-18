import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { compileFunction } from 'node:vm'
import { build } from 'esbuild'

test('后台提醒 · 不弹出窗口，通知仅显示来源，点击一次定位，通知不可用时不阻断收信', async () => {
  // 使用替身，避免在运行测试的电脑上创建真实系统通知。
  const shown = []
  class Notification extends EventEmitter {
    static isSupported() {
      return true
    }
    constructor(options) {
      super()
      this.options = options
    }
    show() {
      shown.push(this)
    }
    close() {
      this.emit('close')
    }
  }
  const app = { isPackaged: false }
  const output = await build({
    entryPoints: ['src/background.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
    write: false,
  })
  const mod = { exports: {} }
  const require = createRequire(import.meta.url)
  const load = compileFunction(output.outputFiles[0].text, ['module', 'require'])
  load(mod, (id) => (id === 'electron' ? { app, Notification } : require(id)))
  const bg = new mod.exports.Background()
  const message = { room: 'room', key: 'message-123', title: '收到新任务', from: '小林' }
  let opened = 0
  const open = () => opened++
  bg.alert(message, open)
  assert.equal(shown.length, 0)
  app.isPackaged = true
  bg.alert(message, open)
  assert.equal(shown.length, 1)
  assert.deepEqual(shown[0].options, { title: '收到新任务', body: '来自 @小林，点击查看' })
  assert.equal(opened, 0)
  shown[0].emit('click')
  shown[0].emit('click')
  assert.equal(opened, 1)
  bg.alert(message, open)
  shown[1].emit('failed', {}, 'unavailable')
  bg.alert(message, open)
  let closed = false
  shown[2].once('close', () => {
    closed = true
  })
  bg.close()
  assert.ok(closed)
  Notification.isSupported = () => false
  bg.alert(message, open)
  assert.equal(shown.length, 3)
  assert.equal(opened, 1)
})
