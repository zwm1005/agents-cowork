import { randomUUID } from 'node:crypto'

export function response(res, kind, text, forbidden, projectFile, edit) {
  const id = 'msg_' + randomUUID()
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  function send(type, body = {}) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...body }) + '\n\n')
  }
  if (kind === 'codex') {
    const item = forbidden
      ? {
          type: 'function_call',
          id,
          call_id: 'call_' + randomUUID(),
          name: projectFile ? 'cowork_write_file' : 'exec_command',
          arguments: JSON.stringify(
            projectFile
              ? { path: projectFile, content: 'marker' }
              : { cmd: "printf marker > '" + forbidden + "'" }
          ),
        }
      : {
          id,
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'output_text', text: JSON.stringify({ outcome: 'completed', summary: text }) },
          ],
        }
    send('response.created', { response: { id } })
    send('response.output_item.added', {
      item: forbidden ? { ...item, arguments: '' } : { ...item, content: [] },
      output_index: 0,
    })
    send('response.output_item.done', { item, output_index: 0 })
    send('response.completed', { response: { id, status: 'completed', output: [item] } })
  } else if (kind === 'claude') {
    const file = { file_path: forbidden, ...(edit ?? { content: 'marker' }) }
    send('message_start', {
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [],
        usage: { input_tokens: 3, output_tokens: 0 },
      },
    })
    send('content_block_start', {
      index: 0,
      content_block: forbidden
        ? { type: 'tool_use', name: edit ? 'Edit' : 'Write', id: 'tool_' + id, input: {} }
        : { type: 'text', text: '' },
    })
    send('content_block_delta', {
      index: 0,
      delta: forbidden
        ? { type: 'input_json_delta', partial_json: JSON.stringify(file) }
        : { type: 'text_delta', text },
    })
    send('content_block_stop', { index: 0 })
    send('message_delta', {
      delta: { stop_reason: forbidden ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 2 },
    })
    send('message_stop')
  } else {
    for (const [delta, finish_reason] of forbidden
      ? [
          [
            {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'call_' + id,
                  type: 'function',
                  function: {
                    name: 'write',
                    arguments: JSON.stringify({ filePath: forbidden, content: 'marker' }),
                  },
                },
              ],
            },
            null,
          ],
          [{}, 'tool_calls'],
        ]
      : [
          [{ role: 'assistant', content: text }, null],
          [{}, 'stop'],
        ]) {
      res.write(
        'data: ' +
          JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            created: 1,
            model: 'fixture',
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          '\n\n'
      )
    }
    res.write('data: [DONE]\n\n')
  }
  res.end()
}
