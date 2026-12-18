import { sourceUrl } from '../services'
import { A2A_PROTOCOL_VERSION } from '@a2a-js/sdk'

// 只公开静态技能和管理员配置的地址，绝不使用请求头拼卡片。
export function agentCard(origin: string, version: string) {
  return {
    name: 'Agents CoWork 只读分析',
    documentationUrl: sourceUrl,
    description: '分析提交的文本和已授权工作区的脱敏片段，生成文本结论。',
    supportedInterfaces: [
      { url: origin + '/a2a', protocolBinding: 'JSONRPC', protocolVersion: A2A_PROTOCOL_VERSION },
    ],
    version,
    capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
    securitySchemes: { clientToken: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
    securityRequirements: [{ schemes: { clientToken: { list: [] } } }],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [
      {
        id: 'readonly-analysis',
        name: '只读分析',
        description: '计算、解读文本和分析指定项目的脱敏片段。',
        tags: ['analysis', 'read-only'],
      },
    ],
  }
}
