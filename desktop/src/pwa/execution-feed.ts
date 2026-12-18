import type { DisplayMessage } from './execution-types'
import { messages, visible } from './visible'

type Activity = NonNullable<DisplayMessage['activity']>
type State = Activity['state']
type Phase = 'started' | 'completed'
const maxRows = 100
const maxLength = 48000

// 只保留固定词表内的程序名和子命令。不能把命令原文、参数、输出或工作目录带到手机。
const tools = new Set(
  'git npm npx pnpm yarn bun node deno tsc python python3 pip pip3 go cargo rustc java javac mvn gradle swift xcodebuild docker make cmake ruby php rg grep find ls cat head tail sed awk wc diff sort pwd printf mkdir cp mv rm touch curl wget'.split(
    ' '
  )
)
const subcommands: Record<string, string[]> = {
  git: 'status diff show log branch rev-parse ls-files add checkout restore commit fetch pull push switch rebase merge'.split(
    ' '
  ),
  npm: ['run', 'test', 'install', 'ci', 'exec', 'start'],
  pnpm: ['run', 'test', 'install', 'exec', 'build', 'start'],
  yarn: ['run', 'test', 'install', 'build', 'start'],
  go: ['build', 'test', 'run', 'vet'],
  cargo: ['build', 'test', 'run', 'check', 'fmt'],
}
function commandName(item: any) {
  const command = typeof item.command === 'string' ? item.command.slice(0, 2048).trim() : ''
  const body = command.replace(/^(?:\/bin\/)?(?:zsh|bash|sh)\s+-[il]*c\s+['"]?\s*/, '')
  // 多条命令常以设置目录的变量开始。只取固定词表内的命令名，跳过赋值和目录。
  const labels = new Set<string>()
  for (const part of body.split(/(?:;|\n|\|\||&&|\|)/, 48)) {
    const [name, sub] = part
      .trim()
      .replace(/^(?:\/usr(?:\/local)?|\/opt\/homebrew)?\/bin\//, '')
      .split(/[\s'";|&]/, 2)
    if (tools.has(name)) {
      labels.add(subcommands[name]?.includes(sub) ? name + ' ' + sub : name)
    }
    if (labels.size === 3) {
      break
    }
  }
  if (labels.size) {
    return [...labels].join('、')
  }
  switch (item.commandActions?.[0]?.type) {
    case 'read':
      return '文件读取命令'
    case 'listFiles':
      return '文件列表命令'
    case 'search':
      return '搜索命令'
    default:
      return '命令'
  }
}

function filename(path: unknown) {
  const name = typeof path === 'string' ? path.split(/[\\/]/).at(-1) : ''
  if (
    !name ||
    !/^[\p{L}\p{N}_][\p{L}\p{N} _.()+-]{0,79}$/u.test(name) ||
    /password|passwd|secret|token|api[_-]?key|cookie|credential|id_(?:rsa|ed25519)|密码|密钥|[a-z0-9_-]{32,}/i.test(
      name
    ) ||
    visible(name, 80) !== name
  ) {
    return '文件'
  }
  return name
}

// add/delete 是完整内容，update 是 unified diff。分块内以 +++ 或 --- 起头的源码仍需计数。
function counts(op: string, diff: unknown) {
  if (typeof diff !== 'string') {
    return {}
  }
  let added = 0,
    removed = 0
  if (op === 'add' || op === 'delete') {
    const count = (diff.match(/\n/g)?.length ?? 0) + (diff && !diff.endsWith('\n') ? 1 : 0)
    return { added: op === 'add' ? count : 0, removed: op === 'delete' ? count : 0 }
  }
  let hunk = false
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@')) {
      hunk = true
    } else if (!hunk && /^(?:\+\+\+|---)(?:\s|$)/.test(line)) {
      continue
    } else if (line.startsWith('+')) {
      added++
    } else if (line.startsWith('-')) {
      removed++
    }
  }
  return { added, removed }
}

function stateOf(item: any, phase: Phase): State {
  switch (item.status) {
    case 'declined':
      return 'declined'
    case 'failed':
    case 'interrupted':
    case 'cancelled':
      return 'failed'
    case 'inProgress':
    case 'in_progress':
      return 'running'
    case 'completed':
      return 'completed'
  }
  if (phase === 'started') {
    return 'running'
  }
  return item.success === false ||
    item.failure ||
    (typeof item.exitCode === 'number' && item.exitCode !== 0)
    ? 'failed'
    : 'completed'
}

function describe(
  state: State,
  kind: Activity['kind'],
  action: string,
  extra: Partial<Activity> = {}
): DisplayMessage {
  const prefix = { running: '正在', completed: '已', failed: '', declined: '已拒绝' }[state]
  const text = prefix + action + (state === 'failed' ? '失败' : '')
  return { user: false, text, activity: { state, kind, ...extra } }
}

function images(state: State, count: number) {
  return describe(state, 'image', '查看 ' + count + ' 张图像', { count })
}

function files(item: any, state: State) {
  if (!Array.isArray(item.changes) || !item.changes.length) {
    return [describe(state, 'file', '编辑文件')]
  }
  const rows: DisplayMessage[] = []
  for (const change of item.changes.slice(0, maxRows - 1)) {
    const op = change?.kind?.type
    const verb = op === 'add' ? '新增' : op === 'delete' ? '删除' : '编辑'
    const name = filename(change?.kind?.move_path ?? change?.path)
    const stats = state === 'completed' ? counts(op, change?.diff) : {}
    rows.push(describe(state, 'file', verb + ' ' + name, stats))
  }
  if (item.changes.length > rows.length) {
    rows.push(
      describe(state, 'file', '编辑其余 ' + (item.changes.length - rows.length) + ' 个文件')
    )
  }
  return rows
}

function summarize(item: any, phase: Phase): DisplayMessage[] {
  const state = stateOf(item, phase)
  switch (item.type) {
    case 'agentMessage':
    case 'userMessage':
      if (phase !== 'completed' || (item.type === 'userMessage' && !Array.isArray(item.content))) {
        return []
      }
      return messages([item])
    case 'commandExecution': {
      const name = commandName(item)
      return [describe(state, 'command', '运行' + (/^[a-z]/.test(name) ? ' ' : '') + name)]
    }
    case 'fileChange':
      return files(item, state)
    case 'imageView':
      return [images(state, 1)]
    case 'webSearch':
      return [describe(state, 'search', '搜索网页')]
    case 'imageGeneration':
      return [describe(state, 'tool', '生成图像')]
    case 'subAgentActivity': {
      const action = new Map([
        ['started', '启动子任务'],
        ['interacted', '与子任务交互'],
        ['completed', '完成子任务'],
        ['interrupted', '中断子任务'],
      ]).get(item.kind)
      return action ? [describe(state, 'tool', action)] : []
    }
    case 'collabAgentToolCall':
      return [describe(state, 'tool', '调用子任务')]
    case 'mcpToolCall':
    case 'dynamicToolCall':
      return [describe(state, 'tool', '调用工具')]
    default:
      return []
  }
}

// 一轮一个实例。按首次出现顺序保留已脱敏的摘要，完成事件原位更新，不保存原始工具载荷。
export class ExecutionFeed {
  private events = new Map<string | symbol, { done: boolean; rows: DisplayMessage[] }>()
  private user?: string | symbol
  private assistant?: string | symbol

  update(item: any, phase: Phase): void {
    if (!item || typeof item.type !== 'string') {
      return
    }
    const key = typeof item.id === 'string' && item.id ? item.type + ':' + item.id : Symbol()
    if (phase === 'started' && this.events.get(key)?.done) {
      return
    }
    const rows = summarize(item, phase)
    if (!rows.length) {
      if (phase === 'completed') {
        this.events.delete(key)
      }
      return
    }
    this.events.set(key, { done: phase === 'completed', rows })
    if (item.type === 'userMessage') {
      this.user = key
    } else if (item.type === 'agentMessage') {
      this.assistant = key
    }
    if (this.events.size > maxRows) {
      for (const old of this.events.keys()) {
        if (old !== this.user && old !== this.assistant) {
          this.events.delete(old)
          break
        }
      }
    }
  }

  messages(): DisplayMessage[] {
    const rows: DisplayMessage[] = []
    // 同一段回复之间可能穿插命令和几批查看图片的操作，汇总到该段第一次查看的位置。
    const imageGroups = new Map<State, number>()
    for (const event of this.events.values()) {
      for (const row of event.rows) {
        if (!row.activity) {
          imageGroups.clear()
        } else if (row.activity.kind === 'image') {
          const { state } = row.activity
          const pos = imageGroups.get(state)
          if (pos !== undefined) {
            rows[pos] = images(state, (rows[pos].activity?.count ?? 1) + 1)
            continue
          }
          imageGroups.set(state, rows.length)
        }
        rows.push(row)
      }
    }
    // 优先保留最新回复与提问，再从后往前选取能完整展示的动作，最终仍按原始顺序输出。
    let remaining = maxLength
    const keep = new Set<DisplayMessage>()
    const take = (row?: DisplayMessage) => {
      if (row && !keep.has(row) && keep.size < maxRows && row.text.length <= remaining) {
        keep.add(row)
        remaining -= row.text.length
      }
    }
    take(rows.findLast((row) => !row.user && !row.activity))
    take(rows.findLast((row) => row.user))
    for (let i = rows.length - 1; i >= 0 && keep.size < maxRows; i--) {
      take(rows[i])
    }
    return rows.filter((row) => keep.has(row))
  }
}
