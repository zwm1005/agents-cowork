import type { LookupAddress } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'

// 按 IANA 特殊用途网段保守过滤，包括 IPv4 元数据地址、CGNAT 和隧道转换。
const excluded = new BlockList()
for (const cidr of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.31.196.0/24',
  '192.52.193.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '192.175.48.0/24',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
  '168.63.129.16/32',
  '2001::/23',
  '2001:db8::/32',
  '2002::/16',
  '2620:4f:8000::/48',
  '3fff::/20',
]) {
  const [base, prefix] = cidr.split('/')
  excluded.addSubnet(base, Number(prefix), isIP(base) === 4 ? 'ipv4' : 'ipv6')
}
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')

function publicAddress({ address, family }: LookupAddress) {
  if (isIP(address) !== family || address.includes('%')) {
    return false
  }
  if (family === 4) {
    return !excluded.check(address, 'ipv4')
  }
  return family === 6 && globalV6.check(address, 'ipv6') && !excluded.check(address, 'ipv6')
}

export async function resolveTarget(host: string, signal: AbortSignal) {
  signal.throwIfAborted()
  // 系统 DNS 可能同时返回内外网地址。所有结果都须通过校验，仅选择其中一个建立连接。
  const records = await new Promise<LookupAddress[]>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    void lookup(host, { all: true, verbatim: true })
      .then(resolve, () => reject(Error('无法解析远程服务域名')))
      .finally(() => signal.removeEventListener('abort', abort))
  })
  if (!records.length || !records.every(publicAddress)) {
    throw Error('远程服务指向未许可的地址')
  }
  const { address, family } = records.find(({ family }) => family === 4) ?? records[0]
  // 连接目标和握手后的对端检查共用同一个 IP、端口，不接受服务端或业务参数指定的端口。
  return { hostname: address, family, port: 443 as const }
}
