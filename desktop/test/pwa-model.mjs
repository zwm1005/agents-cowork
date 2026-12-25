// 两轮测试只访问回环地址，使用临时 CODEX_HOME 和工作区。
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

async function createProject(binary, home, cwd) {
  const child = spawn(binary, ['app-server', '--stdio'], {
    cwd,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { CODEX_HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
  })
  const send = (id, method, params) =>
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
  const server = createInterface({ input: child.stdout })
  try {
    send(1, 'initialize', {
      clientInfo: { name: 'test_device', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    })
    for await (const line of server) {
      const msg = JSON.parse(line)
      if (msg.error) {
        throw Error('临时项目初始化失败')
      }
      if (msg.id === 1) {
        send(undefined, 'initialized', {})
        send(2, 'project/create', {
          name: '隔离测试',
          roots: [{ path: cwd }],
          idempotencyKey: 'temporary-fixture',
        })
      } else if (msg.id === 2) {
        return msg.result.project.id
      }
    }
    throw Error('临时项目初始化失败')
  } finally {
    server.close()
    child.stdin.end()
    child.kill()
  }
}

export const binary =
  '/Applications/Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'

export async function localModel(t, home, cwd, beforeResponse, commands) {
  const requests = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) {
      raw += part
    }
    if (!req.url.endsWith('/responses')) {
      res.writeHead(404).end()
      return
    }
    const body = JSON.parse(raw)
    requests.push(body)
    const n = requests.length
    if (beforeResponse) {
      await beforeResponse(n)
    }
    const cmd = commands
      ? commands[n - 1]
      : n % 2 === 1
        ? n === 1
          ? 'printf ok > granted.txt'
          : 'printf no > denied.txt'
        : undefined
    const item = cmd
      ? {
          type: 'function_call',
          name: 'exec_command',
          id: 'fc_' + n,
          call_id: 'call_' + n,
          arguments: JSON.stringify({ cmd }),
        }
      : {
          type: 'message',
          id: 'msg_' + n,
          role: 'assistant',
          content: [
            {
              type: 'output_text',
              text: commands ? '测试结束' : n === 2 ? '第一轮样例已写入' : '第二轮已取消本次命令',
            },
          ],
        }
    const id = 'resp_' + n
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const emit = (type, data) =>
      res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
    emit('response.created', { response: { id } })
    emit('response.output_item.added', {
      item: item.arguments ? { ...item, arguments: '' } : { ...item, content: [] },
      output_index: 0,
    })
    emit('response.output_item.done', { item, output_index: 0 })
    emit('response.completed', { response: { id, status: 'completed', output: [item] } })
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const cfg =
    'model_provider="mock"\nmodel="gpt-5.4"\n[model_providers.mock]\nname="Mock"\nwire_api="responses"\nbase_url="http://127.0.0.1:' +
    server.address().port +
    '/v1"\n'
  writeFileSync(join(home, 'config.toml'), cfg)
  const projectId = await createProject(binary, home, cwd)

  return { requests, projectId, cfg }
}

// 使用另一条独立 stdio 连接模拟桌面端。只向临时 CODEX_HOME 请求读历史和恢复会话。
export async function desktop(home, cwd) {
  const child = spawn(binary, ['app-server', '--stdio'], {
    cwd,
    env: { CODEX_HOME: home, HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const exited = once(child, 'close')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  async function call(method, params) {
    const next = ++id
    child.stdin.write(JSON.stringify({ method, params, id: next }) + '\n')
    for (;;) {
      const { value, done } = await lines.next()
      assert.ok(!done, '桌面端连接中断')
      const msg = JSON.parse(value)
      if (!msg.method && msg.id === next) {
        assert.equal(msg.error, undefined)
        return msg.result
      }
    }
  }
  async function close() {
    child.stdin.end()
    child.kill()
    await exited
  }
  try {
    await call('initialize', {
      clientInfo: { name: 'test_desktop', version: '1.0' },
      capabilities: { experimentalApi: true },
    })
    child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n')
    return { call, close }
  } catch (error) {
    await close()
    throw error
  }
}
