import { once } from 'node:events'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { connect, type Server } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createWorkspaceLock, type WorkspaceOwner } from './workspace-lock'

const marker = 'agent-coordination-v1.json'
const socketKey = (directory: string) => {
  const socket = lstatSync(join(directory, 'admin.sock'), { bigint: true })
  if (!socket.isSocket()) {
    throw Error('无效的手机宿主')
  }
  return [socket.dev, socket.ino, socket.birthtimeNs].join(':')
}

// 在加载配对信息和连接网关之前争取管理通道。不能把仍活跃的旧服务从原路径摘掉，
// 否则旧进程仍可接单，新版却会误认为所有手机写入都已接入协调库。
export async function bindPhoneAdmin(directory: string, server: Server) {
  mkdirSync(directory, { mode: 0o700, recursive: true })
  const socket = join(directory, 'admin.sock')
  // 只串行化新宿主的启动，避免两个进程同时回收同一个残留套接字。与工作区占用库独立。
  const startup = new DatabaseSync(join(directory, 'phone-startup.sqlite'))
  try {
    startup.exec('BEGIN EXCLUSIVE')
    if (existsSync(socket)) {
      const key = socketKey(directory)
      const probe = connect(socket)
      probe.setTimeout(1500, () => probe.destroy(Error('手机宿主未响应')))
      try {
        await once(probe, 'connect')
        throw Error('已有手机宿主正在运行')
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== 'ECONNREFUSED' ||
          socketKey(directory) !== key
        ) {
          throw error
        }
        unlinkSync(socket)
      } finally {
        probe.destroy()
      }
    }
    server.listen(socket)
    await once(server, 'listening')
  } finally {
    startup.close()
  }
}

// 只有本版宿主在打开协调库并成功接管本机套接字后才登记。旧版重绑定后不复用旧记录。
export function publishPhoneCoordination(directory: string, independent: boolean) {
  createWorkspaceLock(join(directory, 'agent-coordination')).holders()
  const file = join(directory, marker)
  const data = { pid: process.pid, socket: socketKey(directory), independent }
  const temporary = file + '.' + process.pid
  writeFileSync(temporary, JSON.stringify(data), { mode: 0o600, flag: 'wx' })
  renameSync(temporary, file)
}

export function verifyPhoneCoordination(directory: string) {
  const installed =
    process.platform === 'darwin' &&
    resolve(directory) === join(homedir(), 'Library/Application Support/Agents CoWork PWA') &&
    existsSync(join(homedir(), 'Library/LaunchAgents/local.agents.cowork-h5.plist'))
  if (!installed && !existsSync(join(directory, 'admin.sock'))) {
    return
  }
  try {
    const data = JSON.parse(readFileSync(join(directory, marker), 'utf8'))
    if (
      Number.isSafeInteger(data.pid) &&
      data.pid > 0 &&
      (!installed || data.independent === true) &&
      data.socket === socketKey(directory)
    ) {
      process.kill(data.pid, 0)
      return
    }
  } catch {
    // 无法判定旧服务的写入范围时保持阻塞。
  }
  throw Error('请升级或停用旧手机服务后再启动可写任务')
}

export function phoneWorkspaces(directory: string) {
  let lock: ReturnType<typeof createWorkspaceLock> | undefined
  function ready() {
    verifyPhoneCoordination(directory)
    return (lock ??= createWorkspaceLock(join(directory, 'agent-coordination')))
  }
  return {
    review() {
      if (!lock && !existsSync(join(directory, 'agent-coordination', 'agent-workspaces.sqlite'))) {
        return []
      }
      return ready().review()
    },
    confirmStopped(id: string) {
      return ready().confirmStopped(id)
    },
    tryAcquire(path: string | readonly string[], owner?: WorkspaceOwner) {
      return ready().tryAcquire(path, owner)
    },
    async acquire(path: string | readonly string[], signal: AbortSignal, owner?: WorkspaceOwner) {
      const lease = await ready().acquire(path, signal, owner)
      try {
        verifyPhoneCoordination(directory)
        return lease
      } catch (error) {
        lease.release()
        throw error
      }
    },
  }
}
