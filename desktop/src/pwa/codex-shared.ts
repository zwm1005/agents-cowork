import { createHash } from 'node:crypto'
import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { connect } from 'node:net'
import { dirname, isAbsolute, join } from 'node:path'

export type Shared = {
  send(data: object): void
  onMessage(handler: (data: any) => void): void
  onClose(handler: () => void): void
  close(): void
}

const maxBytes = 16_000_000
const handshakeMs = 2000

// 只接受当前用户 CODEX_HOME 下既有的控制套接字，不启动或重启 daemon。
function endpoint(home: string) {
  const uid = process.getuid?.()
  if (uid === undefined || !isAbsolute(home)) {
    return
  }
  try {
    const root = realpathSync(home)
    const directory = join(root, 'app-server-control')
    const file = join(directory, 'app-server-control.sock')
    const user = lstatSync(root)
    const control = lstatSync(directory)
    const entry = lstatSync(file)
    if (
      !user.isDirectory() ||
      user.uid !== uid ||
      user.mode & 0o022 ||
      !control.isDirectory() ||
      control.uid !== uid ||
      control.mode & 0o077 ||
      entry.uid !== uid
    ) {
      return
    }
    let path = file
    if (entry.isSymbolicLink()) {
      // Codex 在 macOS 上将控制文件映射到短路径，文件名为原路径的 SHA-256。
      // 不跟随指向其他用户、其他 CODEX_HOME 或任意服务的链接。
      const link = readlinkSync(file)
      const short = 'codex-daemon-' + uid
      const temp = realpathSync('/tmp')
      const names = [file, join(home, 'app-server-control', 'app-server-control.sock')]
      const valid = names.some((name) => {
        const hash = createHash('sha256').update(name).digest('hex')
        return link === join(temp, short, hash) || link === join('/tmp', short, hash)
      })
      if (!valid) {
        return
      }
      const parent = lstatSync(dirname(link))
      if (!parent.isDirectory() || parent.uid !== uid || parent.mode & 0o077) {
        return
      }
      path = link
    }
    const socket = lstatSync(path)
    if (
      !socket.isSocket() ||
      socket.uid !== uid ||
      socket.mode & 0o077 ||
      Buffer.byteLength(path) > (process.platform === 'darwin' ? 103 : 107)
    ) {
      return
    }
    return { path, dev: socket.dev, ino: socket.ino, ctime: socket.ctimeMs }
  } catch {
    return
  }
}

export function hasSharedEndpoint(home: string) {
  return !!endpoint(home)
}

// signal 仅用于建连阶段。已接入后由调用方按归属校验并中止自己的轮次，再断开本连接。
export async function openShared(home: string, signal: AbortSignal): Promise<Shared | undefined> {
  const peer = endpoint(home)
  if (!peer || signal.aborted) {
    return
  }
  const { default: WebSocket } = await import('ws')
  if (signal.aborted) {
    return
  }
  return new Promise<Shared | undefined>((resolve) => {
    // 固定协议和请求路径。Unix 文件路径直接交给 net，避免空格、中文或冒号被 URL 改写。
    const ws = new WebSocket('ws+unix:///app-server-control.sock:/', {
      createConnection: () => connect({ path: peer.path }),
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: maxBytes,
    })
    let closed = false
    let message: ((data: any) => void) | undefined
    let disconnected: (() => void) | undefined
    const timer = setTimeout(fail, handshakeMs)
    function cleanup() {
      clearTimeout(timer)
      signal.removeEventListener('abort', fail)
    }
    function finish() {
      if (closed) {
        return
      }
      closed = true
      cleanup()
      resolve(undefined)
      disconnected?.()
    }
    function fail() {
      ws.terminate()
      finish()
    }
    signal.addEventListener('abort', fail, { once: true })
    ws.on('error', fail)
    ws.on('close', finish)
    ws.on('message', (raw, binary) => {
      if (closed) {
        return
      }
      try {
        const data = !binary && JSON.parse(raw.toString())
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          fail()
          return
        }
        message?.(data)
      } catch {
        fail()
      }
    })
    ws.once('open', () => {
      const now = endpoint(home)
      if (
        closed ||
        signal.aborted ||
        !now ||
        now.path !== peer.path ||
        now.dev !== peer.dev ||
        now.ino !== peer.ino ||
        now.ctime !== peer.ctime
      ) {
        fail()
        return
      }
      cleanup()
      resolve({
        onMessage(handler) {
          message = handler
        },
        onClose(handler) {
          if (closed) {
            handler()
          } else {
            disconnected = handler
          }
        },
        send(data) {
          if (closed) {
            return
          }
          try {
            const frame = JSON.stringify(data)
            if (
              ws.readyState !== WebSocket.OPEN ||
              ws.bufferedAmount + Buffer.byteLength(frame) > maxBytes
            ) {
              fail()
              return
            }
            ws.send(frame, (error) => {
              if (error) {
                fail()
              }
            })
          } catch {
            fail()
          }
        },
        close() {
          if (!closed) {
            ws.close()
            const force = setTimeout(() => ws.terminate(), 500).unref()
            ws.once('close', () => clearTimeout(force))
            finish()
          }
        },
      })
    })
  }).catch(() => undefined)
}
