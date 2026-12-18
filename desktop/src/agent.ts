import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { readFileSync, writeFileSync, existsSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { answer, taskID } from './protocol'
import { z } from 'zod'
const root = process.argv[2]
const server = new McpServer({ name: 'tandem', version: '0.11.6' })
const record = z.strictObject({ sample: z.enum(['A', 'B']), expires: z.number(), ...answer.shape })
const text = (msg: string, isError = false) => ({
  content: [{ type: 'text' as const, text: msg }],
  isError,
})
const output = (id: string) => join(root, id + '.reply')
function pending(id: string) {
  const file = join(root, taskID.parse(id) + '.sample')
  if (
    !existsSync(file) ||
    !lstatSync(file).isFile() ||
    lstatSync(file).size > 512 ||
    existsSync(output(id))
  ) {
    throw Error()
  }
  const job = record.parse(JSON.parse(readFileSync(file, 'utf8')))
  if (job.id !== id || job.expires < Date.now()) {
    throw Error()
  }
  return job
}
const opened = new Set<string>()
server.registerTool(
  'tandem_read',
  {
    description: '仅读取用户选择的模拟订单，按行返回本机证据。',
    inputSchema: z.strictObject({ id: taskID }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  ({ id }) => {
    try {
      const job = pending(id)
      opened.add(id)
      return text('模拟订单 ' + job.sample + '\n首次支付 ' + job.result + ' 校验码 ' + job.proof)
    } catch {
      return text('样例无效、已提交或已过期', true)
    }
  }
)
server.registerTool(
  'tandem_submit',
  {
    description:
      '核对已读取的订单。通过后仅将本单编号、枚举结果和证据行号交给 Tandem 返回配对设备。',
    inputSchema: answer,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  (data) => {
    try {
      const expected = pending(data.id)
      if (
        !opened.has(data.id) ||
        data.proof !== expected.proof ||
        data.result !== expected.result
      ) {
        throw Error()
      }
      writeFileSync(output(data.id), JSON.stringify(data), { mode: 0o600, flag: 'wx' })
      opened.delete(data.id)
      return text('本机核对通过，已交给 Tandem。请在软件中查看对端回执。')
    } catch {
      return text('任务已过期、已处理或样例证据不匹配', true)
    }
  }
)
server.connect(new StdioServerTransport()).catch(() => process.exit(1))
