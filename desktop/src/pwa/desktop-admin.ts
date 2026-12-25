import { connect } from 'node:net'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { adminMessageLimit, invitation, phoneList, phoneDecision, type PhoneState } from './management'

// 主进程独占本机管理套接字。渲染进程不能指定路径、读取密钥或执行命令。
export class PhoneAdmin {
  constructor(private readonly directory: string) {}

  private send(command: unknown[]): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const client = connect(join(this.directory, 'admin.sock'))
      const fail = () => {
        client.destroy()
        reject(new Error('手机服务不可用'))
      }
      let data = ''
      let bytes = 0
      client.setEncoding('utf8')
      client.on('error', fail)
      client.setTimeout(12000, fail)
      client.once('connect', () => client.write(JSON.stringify(command) + '\n'))
      client.on('data', (chunk) => {
        // 已绑定多台设备时，响应还包括本机可授权工作区的名称和目录提示。
        bytes += Buffer.byteLength(chunk)
        if (bytes > adminMessageLimit) {
          fail()
          return
        }
        data += chunk
      })
      client.once('end', () => {
        try {
          resolve(JSON.parse(data))
        } catch {
          fail()
        }
      })
    })
  }

  async read(refresh = false): Promise<PhoneState> {
    try {
      return phoneList.parse(await this.send(refresh ? ['list', true] : ['list']))
    } catch {
      return { error: existsSync(join(this.directory, 'mac.json')) ? 'offline' : 'unconfigured' }
    }
  }

  async invite(rotate: boolean) {
    return invitation.parse(await this.send(['invite', rotate === true]))
  }

  async decide(input: unknown) {
    const decision = phoneDecision.parse(input)
    const reply = await this.send(['review', decision])
    return !!reply && typeof reply === 'object' && 'ok' in reply && reply.ok === true
  }
}
