import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { modelQuestion } from '../../question'
import type { LocalInput } from '../service'

const file = z.string().min(1).max(1024)
const read = z.strictObject({ path: file })
const write = read.extend({ content: z.string().max(8192) })
const limit = 64 * 1024
// Darwin 的 <sys/fcntl.h> 定义了 O_NOFOLLOW_ANY，Node 未导出此常量。
// 在打开文件的系统调用中同时拒绝中间目录和末级链接，防止复检后被调换。
const noLinks = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW
export const codexFileTools = [
  {
    type: 'function',
    name: 'cowork_read_file',
    description: '经单次审批读取一个工作区 UTF-8 文本文件，限 64 KiB，使用非隐藏的相对路径。',
    inputSchema: z.toJSONSchema(read),
  },
  {
    type: 'function',
    name: 'cowork_write_file',
    description:
      '经单次审批创建或完整替换一个工作区文本文件，使用非隐藏的相对路径，提供完整新内容。',
    inputSchema: z.toJSONSchema(write),
  },
]

function fileId(stat: BigIntStats) {
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > limit) {
    throw Error('仅允许小型普通文件')
  }
  return [stat.dev, stat.ino, stat.ctimeNs, stat.size].join(':')
}

function snapshot(path: string) {
  const parent = dirname(path)
  const dir = lstatSync(parent, { bigint: true })
  if (!dir.isDirectory() || realpathSync.native(parent) !== parent) {
    throw Error('文件目录已改变')
  }
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  return {
    parent: [dir.dev, dir.ino].join(':'),
    file: stat && fileId(stat),
    size: Number(stat?.size ?? 0n),
  }
}

// CLI 只看到虚拟工具和相对路径。审批后由主进程执行，不向 CLI 放行任何原生命令或文件权限。
export async function codexFile(
  input: LocalInput,
  tool: string,
  args: unknown,
  signal: AbortSignal,
  onWrite: () => void
) {
  const parsed = (tool === 'cowork_write_file' ? write : read).parse(args)
  const name = parsed.path
  const content = 'content' in parsed ? parsed.content : undefined
  if (
    !codexFileTools.some((entry) => entry.name === tool) ||
    !input.access.allowed.includes('approval') ||
    !input.access.agent.features.includes('approval') ||
    isAbsolute(name) ||
    /[\\\p{C}]/u.test(name) ||
    name.split('/').some((part) => !part || part.startsWith('.'))
  ) {
    return
  }
  const path = join(input.access.root, name)
  const before = snapshot(path)
  const writing = typeof content === 'string'
  const title = writing
    ? before.file
      ? 'Codex 请求完整替换文件'
      : 'Codex 请求新建文件'
    : 'Codex 请求读取文件，内容将发送给模型并可能出现在回复中'
  const summary = JSON.stringify({ title, path, size: before.size, content })
  if (
    (!writing && !before.file) ||
    (writing && (content.includes('\0') || modelQuestion(content) !== content)) ||
    summary.length > 8192 ||
    /[\u202a-\u202e\u2066-\u2069]/.test(summary) ||
    modelQuestion(summary) !== summary
  ) {
    return
  }
  await input.validate()
  signal.throwIfAborted()
  const approved = await input.approve(summary)
  await input.validate()
  signal.throwIfAborted()
  if (approved !== true) {
    return
  }
  const current = snapshot(path)
  if (current.parent !== before.parent || current.file !== before.file) {
    return
  }
  // 不在 open 时截断。核对文件描述符和路径指向同一份获批文件后才能读写。
  const flags =
    noLinks |
    constants.O_NONBLOCK |
    (writing ? constants.O_RDWR : constants.O_RDONLY) |
    (before.file ? 0 : constants.O_CREAT | constants.O_EXCL)
  const fd = openSync(path, flags, 0o600)
  try {
    if (!before.file) {
      onWrite()
    }
    const target = fileId(fstatSync(fd, { bigint: true }))
    const opened = snapshot(path)
    if (
      opened.parent !== before.parent ||
      target !== opened.file ||
      (before.file && target !== before.file)
    ) {
      throw Error('文件已改变')
    }
    const data = Buffer.alloc(before.size)
    if (
      readSync(fd, data, 0, data.length, 0) !== data.length ||
      data.includes(0) ||
      fileId(fstatSync(fd, { bigint: true })) !== target
    ) {
      throw Error('无法确认文本内容')
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data)
    if (!writing) {
      return modelQuestion(text)
    }
    if (before.file) {
      onWrite()
    }
    writeFileSync(fd, content)
    ftruncateSync(fd, Buffer.byteLength(content))
    return '已写入'
  } finally {
    closeSync(fd)
  }
}
