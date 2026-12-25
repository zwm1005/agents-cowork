import { execFile } from 'node:child_process'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { promisify } from 'node:util'
import { DshCatalog } from '../mobile/dsh-catalog'
import { runDsh } from './dsh-runner'
import type { NetworkProvider } from '../codex-network'
import type { Runner } from './remote'

const execute = promisify(execFile)
const requirement =
  'anchor apple generic and identifier "com.deepseek.dsh" and certificate leaf[subject.OU] = "NAN929V4UM"'

// 使用已签名桌面应用自带的 SDK 命令。手机、工作区配置和 PATH 均不能选择可执行文件。
async function verify(app: string) {
  const bundle = realpathSync(app)
  await execute('/usr/bin/codesign', ['--verify', '--strict', '-R=' + requirement, bundle], {
    timeout: 12000,
  })
  const binary = realpathSync(join(bundle, 'Contents/Resources/runtime/cli/bin/dsh'))
  if (!binary.startsWith(bundle + sep) || !statSync(binary).isFile()) {
    throw Error('DeepSeek Harness 安装不完整')
  }
  accessSync(binary, constants.X_OK)
  return binary
}

export async function macDsh(getNetwork?: NetworkProvider) {
  for (const dir of ['/Applications', join(homedir(), 'Applications')]) {
    const app = join(dir, 'DeepSeek Harness.app')
    try {
      const binary = await verify(app)
      const home = process.env.DSH_HOME || join(homedir(), '.dsh')
      const catalog = new DshCatalog(home)
      const run: Runner = async (input) => {
        if (binary !== (await verify(app))) {
          throw Error('DeepSeek Harness 已变更')
        }
        await input.validate()
        await runDsh(input, getNetwork)
      }
      return { binary, home, catalog, run }
    } catch {
      continue
    }
  }
}
