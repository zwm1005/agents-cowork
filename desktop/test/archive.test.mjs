import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('群管理仅同步群正文和私信状态，拒绝其他群、明文私信和无关设备', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-archive-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outfile = join(dir, 'module.cjs')
  await build({
    stdin: {
      resolveDir: process.cwd(),
      contents:
        "export { Archive } from './src/archive'; export {archiveRow} from './src/archive-client'",
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
  })
  const { Archive, archiveRow } = createRequire(import.meta.url)(outfile)
  const id = 'a'.repeat(32),
    self = '00112233',
    peer = '00445566'
  const room = {
    id,
    self,
    ownerKey: 'local',
    project: 'orders-demo',
    directory: {
      entries: [
        { device: self, name: '本机' },
        { device: peer, name: '同事' },
      ],
    },
  }
  const config = join(dir, 'test.json')
  const token = 'a'.repeat(64)
  const base = 'https://test.invalid/tandem/'
  writeFileSync(
    config,
    JSON.stringify({ token, room: id.slice(0, 8), project: room.project, owner: self, base }),
    { mode: 0o600 }
  )
  const sent = []
  const archive = new Archive(config, async (url, options) => {
    assert.equal(options.redirect, 'error')
    assert.equal(options.headers.Authorization, 'Bearer ' + token)
    sent.push(JSON.parse(options.body))
    return Response.json(url.endsWith('open') ? { ticket: 'm'.repeat(43) } : { ok: true })
  })
  const same = { peer, id: 'b'.repeat(32), at: Date.now(), mine: false }
  const task = { ...same, type: 'task', text: '私信内容', result: '回传内容', reported: true }
  const chat = { ...same, id: 'c'.repeat(32), type: 'chat', text: '群消息正文' }
  const messages = [
    archiveRow({ ...task, image: 'data:image/png;base64,AAAA', threadId: 'private' }, self),
    archiveRow(chat, self),
  ]
  assert.equal(archiveRow({ ...task, sample: 'A' }, self), undefined)
  assert.equal(archiveRow({ ...task, mine: true }, self).state, 'replied')
  assert.equal(messages[0].state, 'confirmed')
  assert.equal(messages[0].recipient, self)
  assert.equal(messages[1].body, chat.text)
  const members = room.directory.entries.map((m) => ({ ...m, online: true, reachable: true }))
  const input = { room: id, members, messages }
  assert.equal(archive.enabled({ ...room, ownerKey: undefined }), false)
  await assert.rejects(archive.upload({ ...room, id: 'f'.repeat(32) }, input))
  await assert.rejects(archive.upload(room, { ...input, members: members.slice(1) }))
  await assert.rejects(
    archive.upload(room, { ...input, messages: [{ ...messages[0], body: task.text }] })
  )
  await archive.upload(room, input)
  assert.equal(await archive.link(room), base + '#' + 'm'.repeat(43))
  assert.deepEqual(sent, [input, { room: id }])
  const renamed = { ...room, aliases: { [self]: '新群主昵称', [peer]: '同事新昵称' } }
  const roster = members.map((m) => ({ ...m, name: renamed.aliases[m.device] }))
  await assert.rejects(archive.upload(renamed, input))
  await archive.upload(renamed, { ...input, members: roster })
  assert.equal(sent.length, 3)
  assert.deepEqual(sent[2], input)
  assert.equal(roster[0].name, '新群主昵称')
  assert(!JSON.stringify(sent).includes(task.text))
  assert(!JSON.stringify(sent).includes(task.result))
})

test('群主批准时立即同步新成员，后台同步不含群密钥、设备凭据和消息', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-members-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outfile = join(dir, 'module.cjs')
  await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { Archive } from './src/archive'
        export { createRoom, keys, admit } from './src/membership'`,
    },
    bundle: true,
    platform: 'node',
    outfile,
  })
  const { Archive, createRoom, keys, admit } = createRequire(import.meta.url)(outfile)
  const owner = await createRoom('test', 'AA000011', '群主')
  const base = 'https://test.invalid/tandem/'
  const file = join(dir, 'admin.json')
  writeFileSync(
    file,
    JSON.stringify({ token: 'b'.repeat(64), room: owner.id, owner: owner.self, project: 'test', base }),
    { mode: 0o600 }
  )
  const sent = []
  const archive = new Archive(file, async (url, options) => {
    sent.push({ url, body: JSON.parse(options.body) })
    return Response.json({ ok: true })
  })
  await archive.syncMembers(owner)
  const next = await admit(owner, { device: 'BB000011', name: '新成员', key: (await keys()).public })
  await archive.syncMembers(next)
  await archive.syncMembers({ ...next, aliases: { BB000011: '改名' } })
  await archive.syncMembers(await createRoom('test', owner.self, '其他群'))
  assert.equal(sent.length, 2)
  assert.equal(sent[1].url, base + 'api/membership')
  const hash = sent[1].body.members[1].digest
  assert.match(hash, /^[a-f0-9]{64}$/)
  assert.deepEqual(sent[1].body, {
    room: owner.id,
    members: [
      { device: owner.self, name: '群主', digest: null },
      { device: 'BB000011', name: '新成员', digest: hash },
    ],
  })
  archive.disconnect(owner.id)
  await archive.syncMembers(next)
  assert.deepEqual(sent[2], sent[1])
})

test('群管理同步 · 失败时重试、按批同步、只发送变化、离群停止', async (t) => {
  const { chromium } = await import('playwright-core')
  const browser = await chromium.launch({
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
  })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  await page.setContent('<div id="root"></div>')
  const out = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
    import { createRoot } from 'react-dom/client'
    import { createElement } from 'react'
    import { useArchive } from './src/archive-client'
    const desk={archiveEnabled:async()=>true,archiveSync:async data=>{
      window.requests.push(data)
      if(window.requests.length===1){
        throw Error('offline')
      }
      return true
    }}
    const state={roomId:'a'.repeat(32),ready:true,owner:true,
      members:[{device:'AC001122',me:true,online:true,reachable:true,name:'测试'}]}
    const items=Array.from({length:19},(_,idx)=>({
      type:'task',mine:false,id:String(idx).padStart(32,'0'),peer:'BC001122',at:Date.now(),text:'仅本机可见'
    }))
    function Test({room,items}){
      return createElement('div',null,useArchive(desk,room,items))
    }
    const root=createRoot(document.getElementById('root'))
    window.requests=[]
    window.draw=(mode)=>{
      if(mode==='result'){
        items[0]={...items[0],result:'内部结果',reported:true}
      }
      root.render(createElement(Test,{room:mode==='leave'?undefined:{...state},items:[...items]}))
    }
    window.draw()
  `,
    },
    define: { 'process.env.NODE_ENV': '"production"' },
    bundle: true,
    platform: 'browser',
    write: false,
  })
  await page.addScriptTag({ content: out.outputFiles[0].text })
  await page.getByText('retry').waitFor()
  await page.evaluate(() => window.draw())
  await page.waitForFunction(() => window.requests.length === 3)
  await page.evaluate(() => window.draw('result'))
  await page.waitForFunction(() => window.requests.length === 4)
  await page.evaluate(() => window.draw('leave'))
  await page.getByText('off').waitFor()
  const data = await page.evaluate(() => window.requests)
  assert.deepEqual(
    data.map((req) => req.messages.length),
    [16, 16, 3, 1]
  )
  assert.equal(data[3].messages[0].state, 'confirmed')
  assert(!JSON.stringify(data).includes('内部结果'))
  assert(!JSON.stringify(data).includes('仅本机可见'))
})
