import { win32 as path } from 'node:path'
import { tmpdir } from 'node:os'
import { windowsEnvironment } from '../windows-codex'
import { spawn } from 'node:child_process'
import { RunnerError, type RunInput } from './codex-runner'

type Frame = { id?: string | number; method?: string; params?: any; result?: any; error?: unknown }
type Message = (frame: Frame) => Promise<unknown>

// SDK 使用按行分隔的 JSON-RPC。系统上下文可能很长，不把子进程的输出或错误透传给手机。
async function* frames(stdout: NodeJS.ReadableStream) {
  stdout.setEncoding('utf8')
  let buffer = ''
  for await (const chunk of stdout) {
    buffer += chunk
    if (buffer.length > 16_000_000) {
      throw new RunnerError('failed')
    }
    let n: number
    while ((n = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, n)
      buffer = buffer.slice(n + 1)
      if (line.trim()) {
        let message
        try {
          message = JSON.parse(line)
        } catch {
          throw new RunnerError('failed')
        }
        if (message?.jsonrpc !== '2.0') {
          throw new RunnerError('unsupported')
        }
        yield message as Frame
      }
    }
  }
}

// 镜像官方 dsh.cmd，直接传 argv，不让 cmd.exe 解释工作区路径或启动参数。
export function windowsDshCommand(binary: string, env: NodeJS.ProcessEnv, temp: string) {
  const { CODEX_HOME, ...clean } = windowsEnvironment(env, '', temp)
  const cli = path.join(
    path.dirname(binary),
    'resources',
    'app.asar',
    'dsh',
    'node_modules',
    '@deepseek-ai',
    'dsh-desktop-host',
    'lib',
    'cli.js'
  )
  return { args: ['--expose-internals', cli], env: { ...clean, ELECTRON_RUN_AS_NODE: '1' } }
}

// Harness 通过 Electron 的 Node 运行时发起模型请求。只传代理变量，
// 同时固定大小写，避免用户 .env、父进程变量或另一款 Agent 的配置改变路由。
export function dshNetworkEnv(network: NodeJS.ProcessEnv = {}) {
  const direct = network.NO_PROXY?.trim() === '*'
  function route(value?: string) {
    if (direct || !value) {
      return ''
    }
    if (!/^(https?|socks5h?):\/\//i.test(value)) {
      throw Error('DeepSeek Harness 需要 HTTP、HTTPS 或 SOCKS5 代理')
    }
    return value.replace(/^socks5h:/i, 'socks5:')
  }
  const all = route(network.ALL_PROXY)
  const http = route(network.HTTP_PROXY ?? all)
  const https = route(network.HTTPS_PROXY ?? all)
  const enabled = !!(http || https)
  const bypass = enabled ? (network.NO_PROXY ?? 'localhost,127.0.0.1,::1') : '*'
  return {
    HTTP_PROXY: http,
    http_proxy: http,
    HTTPS_PROXY: https,
    https_proxy: https,
    ALL_PROXY: all,
    all_proxy: all,
    NO_PROXY: bypass,
    no_proxy: bypass,
    NODE_USE_ENV_PROXY: enabled ? '1' : '0',
  }
}

// 一轮一个子进程，一次只发送一个请求。等待 session/wait 期间也处理 SDK 的单次审批。
export function dshRpc(q: RunInput, network: NodeJS.ProcessEnv, patch: string, message: Message) {
  const command =
    process.platform === 'win32'
      ? windowsDshCommand(q.binary, process.env, tmpdir())
      : {
          args: [],
          env: { HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
        }
  const child = spawn(q.binary, [...command.args, '--profile', 'sdk', '--patch', patch], {
    cwd: q.cwd,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
    shell: false,
    env: {
      ...command.env,
      ...dshNetworkEnv(network),
      LANG: 'en_US.UTF-8',
      DSH_HOME: q.home,
      DSH_PERMISSION_MODE: 'workspace-write',
      DSH_PRIMARY_RUNTIME: '',
      DISABLE_AUTO_UPDATE: 'true',
    },
  })
  const input = frames(child.stdout)
  let sequence = 0
  let closing = false
  let timer: NodeJS.Timeout | undefined
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  const stopped = new Promise<void>((resolve) =>
    child.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
  )
  // 此版 SDK 没有单独的 cancel 方法。关闭本轮运行时，由它释放会话锁并刷盘。
  function stop() {
    if (closing || child.exitCode !== null || child.signalCode !== null || !child.pid) {
      return
    }
    closing = true
    child.kill('SIGTERM')
    timer = setTimeout(() => child.kill('SIGKILL'), 3000)
  }
  child.on('error', stop)
  child.stdin.on('error', stop)
  q.signal.addEventListener('abort', stop, { once: true })

  function send(frame: Frame) {
    q.signal.throwIfAborted()
    if (!child.stdin.writable || closing) {
      throw new RunnerError('unavailable')
    }
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  }

  async function request(method: string, params: object = {}) {
    const id = ++sequence
    send({ id, method, params })
    const deadline = setTimeout(
      stop,
      method === 'session/wait' || method === 'session/prompt'
        ? 30 * 60_000
        : process.platform === 'win32' && method === 'initialize'
          ? 120_000
          : 30_000
    )
    try {
      for (;;) {
        const { value: frame, done } = await input.next()
        q.signal.throwIfAborted()
        if (done) {
          throw new RunnerError('unavailable')
        }
        if (frame.method) {
          if (frame.id === undefined) {
            await message(frame)
            continue
          }
          // 审批可能一直无人响应。停止时不依赖调用者先完成审批 Promise。
          const result = await Promise.race([
            message(frame),
            exited.then(() => {
              throw new RunnerError('unavailable')
            }),
          ])
          send(
            result === undefined
              ? { id: frame.id, error: { code: -32601, message: 'Unsupported request' } }
              : { id: frame.id, result }
          )
          continue
        }
        if (frame.id !== id || frame.error || !frame.result) {
          throw new RunnerError(method === 'session/resume' ? 'conflict' : 'failed')
        }
        return frame.result
      }
    } finally {
      clearTimeout(deadline)
    }
  }

  async function close(completed: boolean) {
    q.signal.removeEventListener('abort', stop)
    if (!completed) {
      stop()
      child.stdout.destroy()
    } else if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end()
      const timeout = setTimeout(stop, process.platform === 'win32' ? 12000 : 3000)
      await stopped
      clearTimeout(timeout)
    }
    await stopped
    if (completed && child.exitCode !== 0) {
      throw new RunnerError('failed')
    }
  }
  return { request, close }
}
