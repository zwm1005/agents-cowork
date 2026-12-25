import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  mkdtempSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build, buildSync } from 'esbuild'
import { chromium } from 'playwright-core'
import { createRequire } from 'node:module'
import { localize, localization } from '../scripts/localize.mjs'
const source = buildSync({
  stdin: {
    contents: [
      'agents/read-mcp',
      'forum/materials',
      'forum/analysis',
      'language',
      'message-content',
      'app-runner',
    ]
      .map((p) => "export * from './src/" + p + "'")
      .join('\n'),
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  loader: { '.css': 'empty' },
})
const module = { exports: {} }
new Function('module', 'require', source.outputFiles[0].text)(
  module,
  createRequire(import.meta.url)
)
const {
  label,
  resolveLanguage,
  diagramURL,
  selectedMaterials,
  forumReader,
  mcpCatalog,
  withReadTools,
  appRunner,
} = module.exports
function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-options-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
test('Mermaid · 在本机绘制流程图和时序图，不引入远程字体，无法解析时保留源码', () => {
  for (const text of ['graph TD\n A-->B', 'sequenceDiagram\n Alice->>Bob: Hi']) {
    const src = diagramURL(text)
    assert.match(src, /^data:image\/svg\+xml/)
    assert.doesNotMatch(decodeURIComponent(src), /@import|googleapis|<script|<image/)
  }
  const dotted = decodeURIComponent(diagramURL('graph LR\nA-.-B'))
  assert.ok(dotted.includes('>A</text>') && dotted.includes('>B</text>'))
  const graph = decodeURIComponent(diagramURL('graph TD\n A-->B-->C'))
  assert.equal(graph.match(/marker-end=/g)?.length, 2)
  for (const name of ['A', 'B', 'C']) {
    assert.ok(graph.includes('>' + name + '</text>'))
  }
  assert.ok(
    decodeURIComponent(diagramURL('graph LR;A[原文-->保留]-->B')).includes('原文--&gt;保留')
  )
  for (const bad of [
    'graph TD\nA-->',
    'graph LR\nA --> B & C; C-->',
    'sequenceDiagram\n<script>',
    'graph TD\nclick A "https://example.invalid"',
    'graph LR\n' + 'A-->B;'.repeat(80),
    'pie',
  ]) {
    assert.equal(diagramURL(bad), undefined)
  }
})
test('语言 · 只标记静态界面文字，变量、消息、输入值和点击行为保持原文', () => {
  assert.equal(resolveLanguage('system', 'zh-TW'), 'zh-Hant')
  assert.equal(resolveLanguage('system', 'en-US'), 'en')
  assert.equal(label('设置', 'en'), 'Settings')
  assert.equal(label('设置', 'zh-Hant'), '設置')
  const code = localize(
    'const x=<button title="设置" value="发送" onClick={()=>save("编辑")}>{peer}设置</button>',
    'demo.tsx'
  )
  assert.match(code, /title=\{__acwLabel/)
  assert.match(code, /value="发送"/)
  assert.ok(code.includes('save("编辑")'))
  assert.ok(code.includes('{peer}{__acwLabel'))
})
test('CodeGraph · 只用选定项目已存在的索引，按群验证，授权失效即停用', async (t) => {
  const root = setup(t)
  const dir = join(root, '.codegraph')
  mkdirSync(dir)
  const db = new DatabaseSync(join(dir, 'codegraph.db'))
  db.exec(
    "CREATE TABLE nodes(id INTEGER,name TEXT);CREATE TABLE edges(source INTEGER,target INTEGER,kind TEXT);INSERT INTO nodes VALUES(1,'start'),(2,'run'),(3,'stop'); INSERT INTO edges VALUES(1,2,'calls'),(2,3,'calls'),(1,3,'imports')"
  )
  db.close()
  const g = await mcpCatalog(root, 'cowork_local_codegraph')
  const signal = AbortSignal.timeout(5000)
  let active = true
  const check = async () => {
    if (!active) {
      throw Error()
    }
  }
  const tool = async (path, run) =>
    withReadTools(
      root,
      g,
      signal,
      check,
      (bridge) => run((args) => bridge.call('cowork_query_0', args, signal)),
      path
    )
  const child = join(root, 'child')
  mkdirSync(child)
  await assert.rejects(
    tool(child, (query) => query({ symbol: 'run' })),
    { reason: 'index' }
  )
  assert.ok(!existsSync(join(child, '.codegraph')))
  await assert.rejects(
    withReadTools(
      root,
      { ...g, revision: 'f'.repeat(64) },
      signal,
      check,
      async () => assert.fail(),
      root
    ),
    { reason: 'grant' }
  )
  await tool(root, async (query) => {
    await assert.rejects(query({ symbol: 'run', path: child }), { reason: 'arguments' })
    const rows = JSON.parse(await query({ symbol: 'run' })).calls
    assert.equal(rows.length, 2)
    active = false
    await assert.rejects(query({ symbol: 'run' }), { reason: 'grant' })
  })
})
test('指定资料 · 越界、敏感文件和软链接不可选，模型只接收确认过的片段', async (t) => {
  const root = setup(t)
  const dir = join(root, 'project')
  mkdirSync(dir)
  const good = join(dir, 'note.md')
  writeFileSync(good, '演示资料')
  const other = join(root, 'second.md')
  writeFileSync(other, '其他资料')
  const bad = join(dir, 'bad.md')
  writeFileSync(bad, 'password: dummy-example')
  assert.throws(() => selectedMaterials(dir, [bad]))
  assert.throws(() => selectedMaterials(dir, [other]))
  if (process.platform !== 'win32') {
    symlinkSync(other, join(dir, 'more.md'))
    assert.throws(() => selectedMaterials(dir, [join(dir, 'more.md')]))
  }
  const materials = selectedMaterials(dir, [good])
  const reader = forumReader(
    async (mode, input, signal, task, stage, tools) => {
      assert.equal(mode, 'incoming')
      assert.deepEqual(input.snippets, ['note.md\n演示资料'])
      assert.equal(tools, undefined)
      return { summary: '完成' }
    },
    root,
    async () => true
  )
  assert.equal(
    await reader({
      materials,
      root: dir,
      instruction: '分析项目代码',
      signal: AbortSignal.timeout(1000),
      validate() {},
      mcp: {},
    }),
    '完成'
  )
})
test(
  '只读自检 · 在建立会话后停止，分项显示返回的隔离状态，不启动模型回合',
  { skip: process.platform === 'win32' },
  async (t) => {
    const home = setup(t)
    const file = join(home, 'fixture')
    const flag = join(home, 'unexpected')
    writeFileSync(
      file,
      '#!' +
        process.execPath +
        '\n' +
        `
 const send=(id,result)=>console.log(JSON.stringify({id,result}))
 require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const {id,params,method}=JSON.parse(line)
 if(method==='initialize'){send(id,{})}
 if(method==='thread/start'){
  send(id,{thread:{id:'dry',ephemeral:true},cwd:params.cwd,isolatedDynamicTools:true,approvalPolicy:'never',sandbox:{type:'readOnly',networkAccess:true},runtimeWorkspaceRoots:[],instructionSources:[]})
 }
 if(method==='turn/start'){require('node:fs').writeFileSync(${JSON.stringify(flag)},'1')}
 })`,
      { mode: 0o700 }
    )
    const run = appRunner(
      home,
      async () => file,
      async () => ({})
    )
    let checks
    await run(
      'text',
      {
        message: '',
        inspectIsolation: (result) => {
          checks = result
        },
      },
      AbortSignal.timeout(5000)
    )
    assert.deepEqual(checks, { files: true, network: false, history: true, temporary: true })
    const source = readFileSync(file, 'utf8')
    writeFileSync(
      file,
      source
        .replace('networkAccess:true', 'networkAccess:false')
        .replace('isolatedDynamicTools:true', 'isolatedDynamicTools:false')
        .replace('instructionSources:[]', "instructionSources:['other']")
    )
    await assert.rejects(
      forumReader(
        run,
        home,
        async () => true
      )({
        instruction: '仅分析选中资料',
        materials: ['确认过的文字'],
        root: home,
        signal: AbortSignal.timeout(5000),
        validate() {},
      }),
      { reason: 'isolation' }
    )
    assert.equal(existsSync(flag), false)
  }
)

test('个人项目锁仅在已经投递但未确认完成时隔离', async () => {
  const { runPersonalCodex } = module.exports
  for (const mode of ['before', 'disconnect', 'cancel', 'completed']) {
    const state = []
    const lock = {
      path: '/project',
      release: () => state.push('release'),
      quarantine: () => state.push('quarantine'),
    }
    const controller = new AbortController()
    const job = { root: lock.path, signal: controller.signal, instruction: '测试', validate() {} }
    const run = runPersonalCodex(job, lock, async (_, input, signal, task) => {
      if (mode === 'before') {
        controller.abort()
      }
      task.started('thread')
      if (mode === 'cancel') {
        controller.abort()
        signal.throwIfAborted()
      }
      if (mode === 'disconnect') {
        throw Error('失联')
      }
      task.completed({ threadId: 'thread', turnId: 'turn' })
      return { summary: '完成' }
    })
    if (mode === 'completed') {
      assert.equal(await run, '完成')
    } else {
      await assert.rejects(run)
    }
    assert.deepEqual(state, ['cancel', 'disconnect'].includes(mode) ? ['quarantine'] : ['release'])
  }
})

test('桌面语言 · 已显示的图表保留源码状态，状态色及已加载的问答不变', async (t) => {
  const browser = await chromium.launch({
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    headless: true,
  })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const script = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
      import {createRoot} from 'react-dom/client'
      import {useState} from 'react'
      import {chooseLanguage,useLanguage,label} from './src/language'
      import {useArchive} from './src/forum/picker'
      import {MessageContent} from './src/message-content'
      import {Activity} from './src/agents/settings-shared'
      const posts = Array.from({length:512},(_,i)=>({by:'A',id:String(i)}))
      window.desk = {forum: async () => ({page:{posts:posts.slice(0,10)}})}
      window.choose = chooseLanguage
      function App() {
        const [n,set] = useState(510)
        useLanguage()
        const archive = useArchive({room:'a',posts:posts.slice(n-500,n),older:n-500},'')
        return <div>
          <button id="older" onClick={archive.more}>older</button>
          <button id="more" onClick={()=>set(512)}>more</button>
          <output>{archive.data.posts.length}</output>
          <Activity value={label("失败")} />
          <MessageContent text={window.source} />
          <MessageContent text="受阻 · 用户原文" reply />
        </div>
      }
      createRoot(document.querySelector('#app')).render(<App/>)
    `,
    },
    write: false,
    bundle: true,
    platform: 'browser',
    plugins: [localization],
    loader: { '.css': 'empty' },
    jsx: 'automatic',
  })
  await page.setContent('<div id="app"></div>')
  await page.evaluate(() => {
    window.source = '```mermaid\ngraph LR\nA-->B\n```'
  })
  await page.addScriptTag({ content: script.outputFiles[0].text })
  await page.locator('#older').click()
  await page.getByText('510', { exact: true }).waitFor()
  await page.locator('#more').click()
  await page.getByText('512', { exact: true }).waitFor()
  await page.getByRole('button', { name: '源码' }).click()
  await page.evaluate(() => window.choose('en'))
  await page.getByRole('button', { name: 'Preview' }).waitFor()
  assert.ok((await page.locator('pre').innerText()).includes('A-->B'))
  assert.equal(await page.locator('.am-activity.error').innerText(), 'Failed')
  assert.equal(await page.locator('.reply-state').innerText(), 'Blocked')
  assert.ok((await page.locator('.message-md').last().innerText()).includes('用户原文'))
  assert.equal(await page.locator('output').innerText(), '512')
})
