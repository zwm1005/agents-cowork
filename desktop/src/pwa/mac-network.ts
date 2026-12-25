import { execFile, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import type { NetworkProvider, ProxyResolver } from '../codex-network'
import type { ProxyAgent } from '../proxy-address'

const execute = promisify(execFile)
// 独立的 LaunchAgent 没有 Electron 会话。让 CFNetwork 处理系统例外列表，
// 只返回静态路由，不求值 PAC 脚本，不读取代理账号。URL 作为单独参数传入。
const lookup = `
function run(args) {
  ObjC.import("CFNetwork")
  const routes = $.CFNetworkCopyProxiesForURL($.NSURL.URLWithString(args[0]), $.CFNetworkCopySystemProxySettings())
  const first = ObjC.deepUnwrap(ObjC.castRefToObject(routes))[0]
  const type = first.kCFProxyTypeKey
  if (type === "kCFProxyTypeNone") {
    return "DIRECT"
  }
  const scheme = { kCFProxyTypeHTTP: "PROXY", kCFProxyTypeHTTPS: "PROXY", kCFProxyTypeSOCKS: "SOCKS5" }[type]
  if (!scheme) {
    throw Error("unsupported proxy")
  }
  const host = first.kCFProxyHostNameKey
  return scheme + " " + (host.includes(":") && !host.startsWith("[") ? "[" + host + "]" : host) + ":" + first.kCFProxyPortNumberKey
}`

export const macSystemProxy: ProxyResolver = async (url) => {
  const { stdout } = await execute(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', lookup, new URL(url).origin],
    {
      timeout: 4000,
      maxBuffer: 4096,
    }
  )
  return stdout.trim()
}

// 仅通过托管子进程的私有 IPC 往返，不接收手机指定的 URL 或代理。
export function serveDesktopNetwork(
  child: ChildProcess,
  providers: Record<ProxyAgent, NetworkProvider>
) {
  child.on('message', async (message: { networkId?: number; agent?: unknown }) => {
    if (!Number.isSafeInteger(message?.networkId)) {
      return
    }
    const agent = message.agent
    const network =
      agent === 'codex' || agent === 'dsh' ? await providers[agent]().catch(() => null) : null
    if (child.connected) {
      child.send({ networkId: message.networkId, network }, () => {})
    }
  })
}

let serial = 0
// 桌面托管时由主进程按当前模型的系统路由（含 PAC）和用户选择计算。
export const desktopNetwork = (agent: ProxyAgent = 'codex') =>
  new Promise<NodeJS.ProcessEnv>((resolve, reject) => {
    const networkId = ++serial
    const timer = setTimeout(() => finish(), 10000)
    function finish(network?: NodeJS.ProcessEnv) {
      clearTimeout(timer)
      process.off('message', receive)
      if (network) {
        resolve(network)
      } else {
        reject(Error('无法读取桌面代理设置'))
      }
    }
    function receive(message: { networkId: number; network?: NodeJS.ProcessEnv }) {
      if (message?.networkId === networkId) {
        finish(message.network)
      }
    }
    if (!process.send || !process.connected) {
      finish()
      return
    }
    process.on('message', receive)
    process.send({ networkId, agent }, (error: Error | null) => {
      if (error) {
        finish()
      }
    })
  })
