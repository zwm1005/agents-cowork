import { dirname, join } from 'node:path'
import { UpdateStore } from './store'

declare const __PUBLIC_KEY__: string
declare const __BASE_VERSION__: string
// 保持 Codex 中已注册的可执行文件及参数不变，新启动的 MCP 使用最近一次成功启动的代码。
const selected = new UpdateStore(
  dirname(process.argv[2]),
  __PUBLIC_KEY__,
  __BASE_VERSION__,
  process.versions.electron
).select(false)
if (selected.directory) {
  require(join(selected.directory, 'dispatch-mcp.cjs'))
} else {
  require('../dispatch-mcp')
}
