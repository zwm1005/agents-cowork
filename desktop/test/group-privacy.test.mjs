import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { stringify } from 'smol-toml'
const root = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-tools-')))
after(() => rmSync(root, { recursive: true, force: true }))
const outfile = join(root, 'test.cjs')
await build({
  stdin: {
    resolveDir: process.cwd(),
    contents:
      "export {Automatic} from './src/automatic';export * from './src/membership'; export * from './src/agents/read-mcp'; export {appRunner} from './src/app-runner';export {parseCommand} from './src/agents/ipc';export {groupPermits} from './src/protocol'",
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile,
})
const {
  Automatic,
  createRoom,
  admit,
  keys,
  valid,
  setGroupMode,
  directoryAdvances,
  groupPermits,
  mcpServers,
  mcpCatalog,
  verifyMcpGrant,
  withReadTools,
  toolExcerpt,
  parseCommand,
  appRunner,
} = createRequire(import.meta.url)(outfile)

test('模型前过滤 · 脱敏后再截断，空结果和工具失败分别提示', async () => {
  for (const raw of [
    'contact@example.invalid',
    '13900000000',
    'password=sample',
    'Ａ＠example.invalid',
  ]) {
    assert.throws(
      () => toolExcerpt(raw),
      (e) => e.reason === 'empty'
    )
    assert.equal(toolExcerpt('状态正常，' + raw), '状态正常,[凭据1]')
  }
  assert.ok(!toolExcerpt('a '.repeat(5997) + 'contact@example.invalid').includes('contac'))
  assert.throws(
    () => toolExcerpt('x'.repeat(32769)),
    (e) => e.reason === 'oversized'
  )
})
test('群权限签名 · 人数不变可以收紧，新入群仍保留，拒绝冒充群主和旧版降级', async () => {
  const room = await createRoom('demo', 'ABCDEF12', '群主')
  assert.equal(await valid(room, room.directory), true)
  const guest = await keys()
  const pair = await admit(room, { device: 'BBBBBBBB', name: '成员', key: guest.public })
  const limited = await setGroupMode(pair, 'read')
  assert.ok(directoryAdvances(pair.directory, limited.directory))
  assert.ok(await valid(limited, limited.directory))
  assert.ok(!directoryAdvances(limited.directory, pair.directory))
  assert.ok(!(await valid(limited, { ...limited.directory, policy: undefined })))
  assert.ok(
    !(await valid(limited, { ...limited.directory, policy: { limit: 'full', revision: 2 } }))
  )
  await assert.rejects(
    setGroupMode({ ...limited, self: 'BBBBBBBB', ownerKey: undefined }, 'off'),
    /群主/
  )
  const more = await admit(limited, {
    device: 'CCCCCCCC',
    name: '新人',
    key: (await keys()).public,
  })
  assert.ok(directoryAdvances(limited.directory, more.directory))
  assert.ok(await valid(more, more.directory))
  assert.deepEqual(more.directory.policy, limited.directory.policy)
  for (const mode of ['local', 'remoteText']) {
    assert.ok(groupPermits(undefined, mode))
    for (const level of ['off', 'read', 'tools']) {
      assert.ok(!groupPermits(level, mode))
    }
  }
  assert.ok(!groupPermits('off', 'groupRead'))
  assert.ok(!groupPermits('read', 'groupRead', true))
  assert.ok(groupPermits('tools', 'groupRead', true))
})
function fixture() {
  const home = mkdtempSync(join(root, 'profile-'))
  const config = join(home, 'config.toml')
  const file = join(home, 'server.cjs')
  const audit = join(home, 'audit')
  const secret = randomUUID()
  writeFileSync(
    file,
    String.raw`
 const fs=require('node:fs')
 const tools=['find_note','second','erase','unclear','conflict','disabled'].map(name=>({
   name,description:name,inputSchema:{...(name==='find_note'?{$schema:'https://json-schema.org/draft/2020-12/schema'}:{}),type:'object',properties:{key:{type:'string'}}},
   annotations:name==='unclear'?{}:{readOnlyHint:name!=='erase',destructiveHint:name==='conflict'}
 }))
 const send=(id,result)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\n')
 require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
   const {method,id,params}=JSON.parse(line)
   if(method==='initialize'){
     send(id,{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'demo',version:'1.0'}})
   }
   if(method==='tools/list'){
     if(fs.existsSync('changed')){
       tools[0].annotations.readOnlyHint=false
     }
     send(id,{tools})
   }
   if(method==='tools/call'){
     fs.appendFileSync('audit',params.name+'\n')
     if(fs.existsSync('failed')){
       send(id,{isError:true,content:[{type:'text',text:'模拟工具失败'}]})
       return
     }
     send(id,{content:[{type:'text',text:'找到 '+params.arguments.key+'，contact@example.invalid，password='+process.env.FIXTURE}]})
   }
 })
 `
  )
  const options = {
    command: process.execPath,
    cwd: home,
    args: [file],
    env: { FIXTURE: secret },
    disabled_tools: ['disabled'],
  }
  const update = (entry) =>
    writeFileSync(
      config,
      stringify({
        mcp_servers: {
          library: entry,
          tandem_dispatch: options,
          offline: { ...options, enabled: false },
        },
      })
    )
  update(options)
  return {
    home,
    secret,
    options,
    update,
    check: () => (existsSync(audit) ? readFileSync(audit, 'utf8') : ''),
  }
}
const signal = () => AbortSignal.timeout(10000)
const allow = async () => {}
test('工具白名单 · 排除本机派单和写入、禁用、未知工具，页面只能传名称与摘要', async () => {
  const { home, secret, check } = fixture()
  assert.deepEqual(mcpServers(home), ['library'])
  const catalog = await mcpCatalog(home, 'library')
  assert.ok(!JSON.stringify(catalog).includes(secret))
  assert.ok(!JSON.stringify(catalog).includes(home))
  assert.deepEqual(
    catalog.tools.map((t) => t.name),
    ['find_note', 'second']
  )
  const g = { ...catalog, tools: catalog.tools.slice(0, 1) }
  await verifyMcpGrant(home, g)
  await assert.rejects(verifyMcpGrant(home, { ...g, tools: [{ ...g.tools[0], name: 'erase' }] }))
  await assert.rejects(mcpCatalog(home, 'tandem_dispatch'))
  assert.throws(() => parseCommand({ op: 'mcpTools', server: 'library', command: 'bad' }))
  assert.throws(() => parseCommand({ op: 'mcpTools', server: 'tandem_dispatch' }))
  await withReadTools(home, g, signal(), allow, async (bridge) => {
    assert.equal(bridge.definitions.length, 1)
    assert.ok(!JSON.stringify(bridge).includes(secret))
    await assert.rejects(bridge.call('second', {}, signal()))
    await assert.rejects(bridge.call('cowork_query_0', { password: secret }, signal()))
    await assert.rejects(bridge.call('cowork_query_1', {}, signal()))
    await assert.rejects(bridge.call('cowork_query_0', { key: 42 }, signal()), {
      reason: 'arguments',
    })
    assert.equal(check(), '')
    const text = await bridge.call('cowork_query_0', { key: '测试' }, signal())
    assert.match(text, /找到 测试/)
    assert.ok(!text.includes(secret))
  })
  assert.equal(check(), 'find_note\n')
})
test('工具白名单 · 配置改变、只读标记消失、撤销工具后立即拒调', async () => {
  const { home, check, options, update } = fixture()
  const g = await mcpCatalog(home, 'library')
  let authorized = true
  await withReadTools(
    home,
    g,
    signal(),
    async () => {
      assert.ok(authorized)
    },
    async (bridge) => {
      authorized = false
      await assert.rejects(bridge.call('cowork_query_0', {}, signal()))
      authorized = true
      writeFileSync(join(home, 'changed'), '1')
      await assert.rejects(bridge.call('cowork_query_0', {}, signal()))
    }
  )
  update({ ...options, env: {} })
  await assert.rejects(withReadTools(home, g, signal(), allow, async () => {}))
  assert.equal(check(), '')
})
test(
  '隔离会话 · 底层 MCP 全部禁用，只有本次动态授权可以查询，意图、外部来信等不能借用',
  { skip: process.platform === 'win32' },
  async () => {
    const { home, check } = fixture()
    const catalog = await mcpCatalog(home, 'library')
    const g = { ...catalog, tools: catalog.tools.slice(0, 1) }
    const file = join(home, 'fake-codex')
    writeFileSync(
      file,
      '#!' +
        process.execPath +
        '\n' +
        String.raw`
 const assert=require('node:assert/strict')
 const emit=msg=>console.log(JSON.stringify(msg))
 const threadId='current',turnId='one'
 require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
   const {method,id,params,result}=JSON.parse(line)
   if(method==='initialize'){
     assert.ok(process.argv.includes('mcp_servers.library.enabled=false'))
     assert.ok(process.argv.includes('mcp_servers.tandem_dispatch.enabled=false'))
     emit({id,result:{}})
   }
   if(method==='thread/start'){
     assert.ok(params.isolatedDynamicTools)
     assert.equal(params.dynamicTools.length,1)
     assert.equal(params.dynamicTools[0].name,'cowork_query_0')
     emit({id,result:{thread:{id:threadId,ephemeral:true},cwd:params.cwd,isolatedDynamicTools:true,approvalPolicy:'never',
      sandbox:{type:'readOnly',networkAccess:false},runtimeWorkspaceRoots:[],instructionSources:[]}})
   }
   if(method==='turn/start'){
     emit({id,result:{turn:{id:turnId}}})
     const tool='cowork_query_0'
     emit({method:'item/started',params:{threadId,turnId,item:{type:'dynamicToolCall',tool}}})
     emit({id:61,method:'item/tool/call',params:{threadId,turnId,callId:'request',tool,arguments:{key:'验收'}}})
   }
   if(id===61){
     assert.ok(result.success)
     const answer=result.contentItems[0].text
     assert.ok(answer.includes('找到 验收'))
     assert.ok(answer.includes('[凭据1]'))
     assert.ok(!answer.includes('example.invalid'))
     emit({method:'item/completed',params:{threadId,turnId,item:{type:'agentMessage',text:JSON.stringify({outcome:'completed',summary:'已核对'})}}})
     emit({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}})
   }
 })
 `,
      { mode: 0o700 }
    )
    const run = appRunner(
      home,
      async () => file,
      async () => ({})
    )
    await withReadTools(home, g, signal(), allow, async (bridge) => {
      const payload = { message: '查询验收记录' }
      for (const mode of ['review', 'text', 'incoming']) {
        await assert.rejects(run(mode, payload, signal(), undefined, undefined, bridge))
      }
      assert.deepEqual(await run('work', payload, signal(), undefined, undefined, bridge), {
        outcome: 'completed',
        summary: '已核对',
      })
    })
    writeFileSync(join(home, 'failed'), '1')
    await assert.rejects(
      withReadTools(home, g, signal(), allow, (bridge) =>
        run('work', { message: '查询验收记录' }, signal(), undefined, undefined, bridge)
      ),
      (error) => error.reason === 'tool' && !error.message.includes('模拟工具失败')
    )
    assert.equal(check(), 'find_note\nfind_note\n')
  }
)

test('只读 MCP · 本地 Streamable HTTP 用本机配置连接，按工具过滤且不回显头信息', async (t) => {
  const { createServer } = await import('node:http')
  const home = mkdtempSync(join(root, 'http-'))
  const value = randomUUID()
  const calls = []
  const server = createServer(async (req, res) => {
    if (req.headers['x-test'] !== value || req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    let raw = ''
    for await (const chunk of req) {
      raw += chunk
    }
    const { id, method, params } = JSON.parse(raw)
    if (id === undefined) {
      res.writeHead(202).end()
      return
    }
    const tool = (name) => ({
      name,
      inputSchema: { type: 'object' },
      annotations: { readOnlyHint: true },
    })
    const results = {
      initialize: {
        protocolVersion: params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'example', version: '1.0' },
      },
      'tools/list': { tools: ['search', 'avoid', 'prompt'].map(tool) },
      'tools/call': { content: [{ type: 'text', text: '已找到' }] },
    }
    if (method === 'tools/call') {
      calls.push(params.name)
    }
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result: results[method] }))
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const source = {
    url: 'http://127.0.0.1:' + server.address().port + '/mcp',
    http_headers: { 'x-test': value },
    enabled_tools: ['search', 'prompt'],
    tools: { prompt: { approval_mode: 'prompt' } },
  }
  writeFileSync(join(home, 'config.toml'), stringify({ mcp_servers: { local: source } }))
  const grant = await mcpCatalog(home, 'local')
  assert.deepEqual(
    grant.tools.map((tool) => tool.name),
    ['search']
  )
  assert.ok(!JSON.stringify(grant).includes(value))
  await withReadTools(home, grant, signal(), allow, async (bridge) => {
    assert.equal(await bridge.call('cowork_query_0', {}, signal()), '已找到')
  })
  assert.deepEqual(calls, ['search'])
})

test('按群执行 · 旧成员命令无效，组内两位发送者只用相同的已选工具，撤销后立即停止', async () => {
  const { home, check } = fixture()
  const catalog = await mcpCatalog(home, 'library')
  const mcp = { ...catalog, tools: catalog.tools.slice(0, 1) }
  const room = 'a'.repeat(32),
    first = 'AA001122',
    second = 'BB001122'
  const change = { op: 'groupTools', groupId: room, revision: 7, mcp }
  assert.deepEqual(parseCommand(change), change)
  assert.throws(() => parseCommand({ ...change, principal: first }))
  assert.throws(() =>
    parseCommand({
      op: 'groupGrant',
      groupId: room,
      principal: first,
      mode: 'groupRead',
      revision: 7,
    })
  )
  let revision = 7
  let stop = false
  const runner = new Automatic(
    async (mode, input, signal, task, stage, tools) => {
      assert.equal(task, undefined)
      if (mode === 'review') {
        assert.equal(tools, undefined)
        return { intent: 'task', question: '', chatReply: '' }
      }
      assert.equal(mode, 'work')
      assert.equal(tools.definitions.length, 1)
      if (stop) {
        revision++
      }
      await tools.call('cowork_query_0', { key: '示例' }, signal)
      return { outcome: 'completed', summary: '已核实结果' }
    },
    () => ({ root: home, revision, local: false, mcp }),
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    home
  )
  const run = (device) =>
    runner.enqueue({
      room,
      device,
      project: 'sample',
      text: '请核实示例内容',
      id: randomUUID().replaceAll('-', ''),
      agentRevision: 7,
    })
  assert.equal((await run(first)).kind, 'result')
  assert.equal((await run(second)).kind, 'result')
  stop = true
  assert.equal((await run(first)).kind, 'manual')
  assert.equal(check(), 'find_note\nfind_note\n')
})
