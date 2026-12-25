import { z } from 'zod'

const storedName = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,96}$/)
  .refine((name) => name !== 'tandem_dispatch')
export const serverName = storedName.refine(
  (name) => name !== 'cowork' && !name.startsWith('cowork_desk_')
)
export const toolName = z.string().regex(/^[A-Za-z0-9_.-]{1,96}$/)
const stamp = z.string().regex(/^[a-f0-9]{64}$/)
// 授权只保存服务、工具名和变更检测摘要。不给渲染进程命令行、服务地址或鉴权信息。
export const storedMcpGrant = z
  .strictObject({
    server: storedName,
    revision: stamp,
    tools: z
      .array(z.strictObject({ name: toolName, stamp }))
      .min(1)
      .max(16),
  })
  .refine((g) => new Set(g.tools.map((t) => t.name)).size === g.tools.length)

export const mcpGrant = storedMcpGrant.refine((g) => serverName.safeParse(g.server).success)

export type McpGrant = z.infer<typeof mcpGrant>
export type ReadTools = {
  definitions: { type: 'function'; name: string; description: string; inputSchema: object }[]
  call: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<string>
}
