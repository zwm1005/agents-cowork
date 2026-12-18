import { createServer } from 'node:http'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'

// 只接受临时目录。测试凭据和 Messages 接口不依赖运行测试的用户配置。
export async function dshModel(home, replies = ['DSH_OK']) {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  if (!realpathSync(home).startsWith(realpathSync(tmpdir()) + sep)) {
    throw new Error('只能在临时目录启动 DeepSeek 测试模型')
  }
  const requests = []
  const apiKey = 'sk-' + 'x'.repeat(32)
  writeFileSync(
    join(home, '.credentials.yaml'),
    `version: 1\nrefs:\n  DEEPSEEK_API_KEY: ${apiKey}\nrecords:\n  cowork/test:\n    kind: grant\n    payload: {}\n`,
    { mode: 0o600, flag: 'wx' }
  )
  const server = createServer(async (req, res) => {
    if (req.headers['x-api-key'] !== apiKey) {
      res.writeHead(401).end()
      return
    }
    if (req.method === 'GET' && req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'deepseek-flash', type: 'model', object: 'model' }] }))
      return
    }
    if (req.method !== 'POST' || req.url !== '/anthropic/v1/messages') {
      res.writeHead(404).end()
      return
    }
    let raw = ''
    for await (const chunk of req) {
      raw += chunk
    }
    const reply = replies[requests.length] ?? 'DSH_OK'
    requests.push(JSON.parse(raw))
    const id = String(requests.length)
    const tool = typeof reply === 'object'
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (type, fields = {}) =>
      res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
    send('message_start', {
      message: {
        id: 'msg_' + id,
        type: 'message',
        role: 'assistant',
        model: 'deepseek-flash',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    })
    if (reply === 'WAIT_UNTIL_ABORT') {
      return
    }
    send('content_block_start', {
      index: 0,
      content_block: tool
        ? { type: 'tool_use', id: 'mock_' + id, name: reply.name, input: {} }
        : { type: 'text', text: '' },
    })
    send('content_block_delta', {
      index: 0,
      delta: tool
        ? { type: 'input_json_delta', partial_json: JSON.stringify(reply.input) }
        : { type: 'text_delta', text: reply },
    })
    send('content_block_stop', { index: 0 })
    send('message_delta', {
      delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 3 },
    })
    send('message_stop')
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const close = () => {
    server.close()
    server.closeAllConnections()
  }
  const baseURL = 'http://127.0.0.1:' + server.address().port + '/anthropic'
  try {
    writeFileSync(join(home, '.env'), 'DEEPSEEK_BASE_URL=' + baseURL + '\n', {
      flag: 'wx',
      mode: 0o600,
    })
  } catch (error) {
    close()
    throw error
  }
  return { requests, baseURL, close }
}
