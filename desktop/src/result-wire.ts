import { z } from 'zod'
import { frame, type Frame, projectID, taskID, messageSize, replyBudget } from './protocol'

// 旧版会拒绝未知的 JSON 字段。使用 SDP 的可选扩展协商长回复，不更改旧版消息格式。
export const partsAttribute = 'a=x-tandem-result-parts:1'
const part = z.strictObject({
  type: z.enum(['result-part', 'task-part']),
  id: taskID,
  project: projectID,
  offset: z.number().int().nonnegative(),
  total: z.number().int().min(1).max(replyBudget),
  text: z.string().min(1).max(messageSize),
})

type Task = Extract<Frame, { type: 'task' }>
export function sendTask(data: Task, extended: boolean, write: (packet: string) => void) {
  if (!data.image && data.text.length <= messageSize) {
    write(JSON.stringify(data))
    return
  }
  if (!extended) {
    throw Error('upgrade-peer')
  }
  writeParts(
    'task-part',
    data,
    JSON.stringify({ text: data.text, image: data.image, replyTo: data.replyTo }),
    write
  )
}
type Result = Extract<Frame, { type: 'result' }>

export function sendResult(data: Result, extended: boolean, write: (packet: string) => void) {
  const { id, project, text } = data
  if (text.length <= messageSize) {
    write(JSON.stringify(data))
    return
  }
  if (!extended) {
    const notice = '\n…（当前客户端仅支持预览，请升级至 0.11.3 或更高版本后重新提问。）'
    const preview = text.slice(0, messageSize - notice.length).replace(/[\ud800-\udbff]$/, '')
    write(JSON.stringify({ ...data, text: preview + notice }))
    return 'preview' as const
  }
  writeParts('result-part', data, text, write)
}
function writeParts(
  type: 'result-part' | 'task-part',
  { id, project }: Task | Result,
  text: string,
  write: (packet: string) => void
) {
  for (let offset = 0; offset < text.length; offset += messageSize) {
    write(
      JSON.stringify({
        type,
        id,
        project,
        offset,
        total: text.length,
        text: text.slice(offset, offset + messageSize),
      })
    )
  }
}

// 有序、可靠的同一条 DataChannel，接收端只在整条消息组装完毕后通知界面并回执。
export class ResultReader {
  private pending?: { type: string; id: string; total: number; size: number; chunks: string[] }
  read(data: unknown, project: string, allowParts: boolean): Frame | undefined {
    const type = (data as { type?: string } | null)?.type
    if (!this.pending && type !== 'result-part' && type !== 'task-part') {
      return frame.parse(data)
    }
    const p = part.parse(data)
    const current = this.pending ?? {
      type: p.type,
      id: p.id,
      total: p.total,
      size: 0,
      chunks: [] as string[],
    }
    if (
      !allowParts ||
      p.project !== project ||
      p.type !== current.type ||
      (p.type === 'result-part' && p.total <= messageSize) ||
      p.id !== current.id ||
      p.total !== current.total ||
      p.offset !== current.size ||
      p.text.length !== Math.min(messageSize, p.total - p.offset)
    ) {
      throw Error('回复分片不匹配')
    }
    current.chunks.push(p.text)
    current.size += p.text.length
    if (current.size < p.total) {
      this.pending = current
      return
    }
    this.pending = undefined
    const text = current.chunks.join('')
    if (p.type === 'task-part') {
      const fields = z
        .strictObject({
          text: z.string(),
          image: z.string().optional(),
          replyTo: taskID.optional(),
        })
        .parse(JSON.parse(text))
      return frame.parse({ type: 'task', project, id: p.id, ...fields })
    }
    return { type: 'result', project, id: p.id, text }
  }
}
