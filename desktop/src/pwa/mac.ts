import { createServer as createSocket, connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { findMacCodex } from '../mac-codex'
import { macDsh } from './dsh-mac'
import { openPhoneService } from './phone-service'
import { CodexProxy } from '../codex-network'
import { desktopNetwork, macSystemProxy } from './mac-network'
import type { State } from './link'

const dir = join(homedir(), 'Library/Application Support/Agents CoWork PWA')
const file = join(dir, 'mac.json')
const sock = join(dir, 'admin.sock')
process.umask(0o077)
function save(state: State, create = false) {
  if (create) {
    mkdirSync(dir, { mode: 0o700, recursive: true })
    writeFileSync(file, JSON.stringify(state), { flag: 'wx', mode: 0o600 })
    return
  }
  writeFileSync(file + '.new', JSON.stringify(state), { mode: 0o600 })
  renameSync(file + '.new', file)
}
async function main() {
  const [cmd, ...args] = process.argv.slice(2)
  if (['invite', 'list', 'approve', 'deny', 'revoke'].includes(cmd)) {
    const client = connect(sock, () => client.write(JSON.stringify([cmd, args[0] || '']) + '\n'))
    let response = ''
    client.on('data', (d) => {
      response += d
    })
    client.on('end', () => {
      const result = JSON.parse(response)
      if (result.error) {
        console.error(result.error)
        process.exitCode = 1
        return
      }
      console.log(JSON.stringify(result, null, 2))
    })
    client.on('error', () => {
      console.error('未连接到 Mac 网页配对服务')
      process.exitCode = 1
    })
    return
  }
  if (!['desktop', 'serve', 'check'].includes(cmd)) {
    throw Error()
  }
  const dsh = await macDsh()
  const home = process.env.CODEX_HOME || join(homedir(), '.codex')
  const binary = await findMacCodex('/Applications/Codex.app').catch(() => '')
  const service = await openPhoneService(
    binary,
    home,
    dsh,
    () =>
      cmd === 'desktop' && !existsSync(file) ? undefined : JSON.parse(readFileSync(file, 'utf8')),
    save,
    cmd === 'check',
    cmd === 'desktop' && process.connected
      ? desktopNetwork
      : new CodexProxy(dir, home, macSystemProxy).network
  )
  const { state, catalog, codex, tasks, link, registry } = service
  if (cmd === 'check') {
    try {
      const extra = await dsh?.catalog.list().catch(() => undefined)
      const snap = state.scope.projects.length
        ? await catalog.snapshot(state.scope, state.secret)
        : undefined
      const first = snap?.threads.sort((a, b) => b.updated - a.updated)[0]
      const page =
        first && (await catalog.history(state.scope, state.secret, first.project, first.id))
      console.log({
        projects: snap?.projects.length ?? 0,
        sessions: snap?.threads.length ?? 0,
        partial: snap?.partial,
        turns: page?.turns.length,
        dshProjects: extra?.projects.length ?? 0,
      })
    } finally {
      service.close()
    }
    return
  }
  if (existsSync(sock)) {
    unlinkSync(sock)
  }
  const admin = createSocket((c) => {
    c.on('error', () => {})
    c.setTimeout(15000, () => c.destroy())
    let message = ''
    c.setEncoding('utf8')
    c.on('data', async (d) => {
      message += d
      if (Buffer.byteLength(message) > 160 * 1024) {
        c.destroy()
        return
      }
      if (!message.includes('\n')) {
        return
      }
      c.pause()
      try {
        const [action, value] = JSON.parse(message)
        if (action === 'invite') {
          const current = link.invite(value === true)
          const ready = await registry.sync(true)
          c.end(
            JSON.stringify(ready ? current : { error: '无法登记这台 Mac，请检查网络和网关连接' }) +
              '\n'
          )
          return
        }
        const reply =
          action === 'review'
            ? await link.review(value, () => !c.destroyed && !c.writableEnded)
            : action === 'list'
              ? { ...(await link.management()), connected: registry.connected }
              : link.admin(action, value)
        if (action !== 'list') {
          await registry.sync()
        }
        c.end(JSON.stringify(reply, null, 2) + '\n')
      } catch {
        c.end()
      }
    })
  }).listen(sock)
  console.log('Mac 手机服务已启动')
  let stopping = false
  const stop = (code = 0) => {
    if (stopping) {
      return
    }
    stopping = true
    admin.close()
    service.close()
    // 给 app-server 时间处理 turn/interrupt 和子进程退出。
    setTimeout(() => process.exit(code), 2600)
  }
  if (cmd === 'desktop' && process.connected) {
    process.on('disconnect', () => stop())
  }
  process.on('SIGTERM', () => stop())
  process.on('SIGINT', () => stop())
  setInterval(() => {
    tasks.sweep()
    if (codex?.closed) {
      stop(1)
    }
  }, 5000)
}
main().catch((e) => {
  console.error('Mac 网页服务失败', e?.code || e?.name)
  process.exit(1)
})
