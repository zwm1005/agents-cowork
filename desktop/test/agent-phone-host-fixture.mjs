// 仅由隔离测试的 esbuild 替换桌面程序发现与外部网关。保留真实的设备校验、审批和写入协调。
import { once } from 'node:events'
import { realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export async function findMacCodex() {
  return ''
}
export async function macDsh() {
  if (realpathSync(homedir()) !== realpathSync(process.cwd())) {
    throw Error('测试宿主必须使用隔离的 HOME')
  }
  if (process.env.PAUSE_START) {
    process.send({ starting: true })
    await once(process, 'disconnect')
  }
  const root = join(homedir(), 'workspace')
  const project = { id: 'example', fingerprint: '1'.repeat(64), name: '示例', roots: [root] }
  return {
    catalog: {
      list: async () => ({ owner: 'owner', projects: [project] }),
      executionTarget: async () => ({ cwd: root, projectId: project.id }),
      validateTarget: async () => {},
    },
    async run({ signal, onThread }) {
      onThread('example-thread')
      await once(signal, 'abort')
    },
  }
}
export class Registry {
  connected = true
  constructor(link) {
    this.link = link
  }
  start() {
    writeFileSync('registered-' + process.pid, this.link.publicKey)
    process.on('message', async (packet) => {
      if (packet.envelope) {
        const { body, tag } = packet.envelope
        const result = await this.link.receive(Buffer.from(body), tag)
        process.send({ result })
      }
    })
  }
  async sync() {
    return true
  }
  close() {}
}
