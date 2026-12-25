// 手工验收入口。只打包受信代码，不接受请求地址、密钥、拨号替换或附加模块参数。
import { buildSync } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--help') {
  console.log(`仅限已获准的 HTTPS 测试服务。Node 22.13+，在 desktop 目录执行
  node scripts/check-agent-a2a.mjs --run < "$private_config"
用安全编辑器在权限 0700 的临时目录创建当前用户独占的 0600 JSON 文件。用完删除。
必填字段
  cardUrl     完整 HTTPS 卡片路径，含 /.well-known/agent-card.json
  endpoint    预先确认的同源 HTTPS JSON-RPC 路径
  tenant      预先确认的租户字符串，无租户用 null
  token       仅本次测试使用的 Bearer，不含 Bearer 前缀
  allowOnce   逐条授权的固定用例名，顺序和次数必须完全一致
仅直答用 ["direct"]。完整用 ["direct","async","ask","supplement","cancel"]。
可选 retiredToken 只用于已撤销的测试令牌或无效合成值，同时在数组首位加 "retired"。
retired 发送「直接 12 32」须返回 401 或 403，确认失效后重新取卡、重绑新凭据。
direct 发送「直接 12 30」应直接回复 42。async 发送「异步 12 31」须经查单得到 43。
ask 发送「20 加多少」须追问，supplement 补充「22」须返回 42。
cancel 再发「20 加多少」后取消这笔新任务。每次发送均核对一次性审批。
不支持任意正文或关闭 TLS 校验。仅输出脱敏 JSON 行，非零退出时请核对已发送步骤，避免重复提交。
本工具不修改服务端凭据，无法证明令牌已在服务端轮换。只对专用合成对端使用。`)
} else if (args.length !== 1 || args[0] !== '--run') {
  console.error('未启用验收。请先运行 node scripts/check-agent-a2a.mjs --help')
  process.exitCode = 2
} else {
  let temp
  try {
    temp = mkdtempSync(join(tmpdir(), 'cowork-a2a-check-'))
    const outfile = join(temp, 'check.cjs')
    buildSync({
      entryPoints: [fileURLToPath(new URL('./check-agent-a2a-flow.mjs', import.meta.url))],
      platform: 'node',
      target: 'node22',
      bundle: true,
      outfile,
      logLevel: 'silent',
    })
    await createRequire(import.meta.url)(outfile).check()
  } catch {
    console.error('验收工具未能正常执行，请检查运行环境')
    process.exitCode = 1
  } finally {
    if (temp) {
      rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}
