import { spawn, execFile } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { modelQuestion } from '../../question'
import type { ProbeEnvironment, Program } from '../discovery'
import type { DriverResult, LocalInput } from '../service'

export type Frame = Record<string, unknown>
export const frame = z.record(z.string(), z.unknown())
export const id = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\p{C}]+$/u)
export type Launch = ProbeEnvironment & Pick<Program, 'executable' | 'args'>
export type Handshake = { protocol: string; version: string; loadSession?: boolean }
export type TextRun = {
  started?: () => void
  claudeAccount?: string
  input: LocalInput
  handshake: Handshake
  session?: string
  fileApproval: boolean
  save?: (sessionId: string) => Promise<void>
}
type Channel<T> = {
  send(value: object): void
  finish(value: T): void
  fail(error?: unknown): void
}
type Handlers = {
  message(data: Frame): void | Promise<void>
  cancel?(): void
  cancelTimeoutMs?: number
}

function invalid(): Error {
  return Error('程序没有返回有效的协议消息')
}

/** 单次 CLI 连接。严格按换行解析，限制每条消息、待处理队列和总输出。stderr 永不转发。 */
export async function stdio<T>(launch: Launch, start: (io: Channel<T>) => Handlers): Promise<T> {
  const { executable, args, cwd, env, signal } = launch
  signal.throwIfAborted()
  if (!isAbsolute(executable) || !isAbsolute(cwd)) {
    throw invalid()
  }
  const windows = process.platform === 'win32'
  const child = spawn(executable, args, {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    detached: !windows,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const closed = new Promise<void>((done) => child.once('close', () => done()))
  let finished = false
  let timer: NodeJS.Timeout | undefined
  let cancel: (() => void) | undefined
  try {
    return await new Promise<T>((resolve, reject) => {
      const fail = (error?: unknown) => {
        if (!finished) {
          finished = true
          reject(error ?? invalid())
        }
      }
      child.once('error', () => fail())
      child.stdin.on('error', () => fail())
      child.stdout.on('error', () => fail())
      const handler = start({
        send(value) {
          if (!finished && child.stdin.writable) {
            child.stdin.write(JSON.stringify(value) + '\n')
          } else if (!finished) {
            fail()
          }
        },
        finish(value) {
          if (!finished) {
            finished = true
            resolve(value)
          }
        },
        fail,
      })
      cancel = () => {
        if (finished) {
          return
        }
        try {
          if (handler.cancel) {
            handler.cancel()
            timer = setTimeout(() => fail(), handler.cancelTimeoutMs ?? 1200)
          } else {
            fail()
          }
        } catch {
          fail()
        }
      }
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) {
        cancel()
      }
      const decoder = new TextDecoder('utf-8', { fatal: true })
      let bytes = 0
      let pending = 0
      let buffer = ''
      let queue = Promise.resolve()
      child.stdout.on('data', (chunk: Buffer) => {
        if (finished) {
          return
        }
        try {
          bytes += chunk.length
          if (bytes > 16 * 1024 * 1024) {
            throw invalid()
          }
          buffer += decoder.decode(chunk, { stream: true })
          let end: number
          while ((end = buffer.indexOf('\n')) !== -1) {
            if (end > 2_000_000 || ++pending > 512) {
              throw invalid()
            }
            const item = frame.parse(JSON.parse(buffer.slice(0, end)))
            buffer = buffer.slice(end + 1)
            queue = queue
              .then(async () => {
                if (!finished) {
                  await handler.message(item)
                }
                pending--
              })
              .catch(fail)
          }
          if (buffer.length > 2_000_000) {
            throw invalid()
          }
        } catch {
          fail()
        }
      })
      child.stdout.once('end', () => void queue.then(() => fail()))
      child.once('exit', (code) => {
        if (code !== 0) {
          fail()
        }
      })
    })
  } finally {
    finished = true
    clearTimeout(timer)
    if (cancel) {
      signal.removeEventListener('abort', cancel)
    }
    child.stdin.end()
    const pid = child.pid
    const stop = (force: boolean) => {
      if (!pid) {
        return
      }
      try {
        if (!windows) {
          process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM')
        } else if (child.exitCode === null && child.signalCode === null) {
          if (!force && env.SystemRoot) {
            execFile(
              join(env.SystemRoot, 'System32', 'taskkill.exe'),
              ['/PID', String(pid), '/T', '/F'],
              { windowsHide: true, timeout: 1200 },
              () => {}
            )
          } else {
            child.kill('SIGKILL')
          }
        }
      } catch {
        // 进程组已经退出。
      }
    }
    await Promise.race([closed, delay(150, undefined, { ref: false })])
    stop(false)
    await Promise.race([closed, delay(350, undefined, { ref: false })])
    stop(true)
    await Promise.race([closed, delay(1000, undefined, { ref: false })])
    if (pid && child.exitCode === null && child.signalCode === null) {
      throw Error('未确认程序退出')
    }
  }
}

const fileArgs = z.strictObject({
  file_path: z.string().optional(),
  filePath: z.string().optional(),
  path: z.string().optional(),
  content: z.string().optional(),
  old_string: z.string().optional(),
  new_string: z.string().optional(),
  replace_all: z.boolean().optional(),
  oldString: z.string().optional(),
  newString: z.string().optional(),
  replaceAll: z.boolean().optional(),
  oldText: z.string().optional(),
  newText: z.string().optional(),
})

/** 仅向本机提供材料完整、可核对的单文件审批，不接管执行命令、网络、目录外或多目标操作。 */
export async function confirmFile(run: TextRun, title: string, raw: Frame) {
  const { input } = run
  const { root, allowed, agent } = input.access
  if (!run.fileApproval || !allowed.includes('approval') || !agent.features.includes('approval')) {
    return false
  }
  const files = [raw.file_path, raw.filePath, raw.path].filter((key) => key !== undefined)
  const content = [raw.content, raw.new_string, raw.newString, raw.newText].filter(
    (key) => key !== undefined
  )
  const [file] = files
  if (
    !fileArgs.safeParse(raw).success ||
    files.length !== 1 ||
    content.length !== 1 ||
    typeof file !== 'string' ||
    !file ||
    /[\p{C}]/u.test(file) ||
    file.split(/[\\/]/).includes('..') ||
    (process.platform === 'win32' && file.replace(/^[a-z]:[\\/]/i, '').includes(':'))
  ) {
    return false
  }
  const path = resolve(root, file)
  const inside = (candidate: string) => {
    const sub = relative(root, candidate)
    return !!sub && !isAbsolute(sub) && !sub.split(sep).some((part) => part.startsWith('.'))
  }
  const identity = () => {
    try {
      const parent = dirname(path)
      if (!inside(path) || realpathSync(parent) !== parent) {
        return
      }
      const dir = lstatSync(parent, { bigint: true })
      const file = lstatSync(path, { bigint: true, throwIfNoEntry: false })
      // 悬空链接用 existsSync 会被误判为待创建文件。
      if (!dir.isDirectory() || (file && (!file.isFile() || file.nlink !== 1n))) {
        return
      }
      return [dir.dev, dir.ino, file?.dev, file?.ino, file?.ctimeNs].join(':')
    } catch {
      return
    }
  }
  const summary = JSON.stringify({ title, path, input: raw })
  const expected = identity()
  if (
    summary.length > 8192 ||
    /[\u202a-\u202e\u2066-\u2069]/.test(summary) ||
    modelQuestion(summary) !== summary ||
    !expected
  ) {
    return false
  }
  try {
    await input.validate()
    input.signal.throwIfAborted()
    const allowedOnce = await input.approve(summary)
    await input.validate()
    return allowedOnce === true && !input.signal.aborted && identity() === expected
  } catch (error) {
    if (input.signal.aborted) {
      // 等待进程返回原轮次的取消回执。
      return false
    }
    throw error
  }
}

export function answer(text: string): DriverResult {
  if (!text.trim() || text.length > 2_000_000) {
    return { state: 'failed' }
  }
  return { state: 'completed', answer: { outcome: 'answer', text: modelQuestion(text) } }
}
