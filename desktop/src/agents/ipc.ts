import { mcpGrant, serverName } from './mcp-grant'
import { z } from 'zod'
import type { AgentCommand } from './management'
import { proxySchema } from './proxy'

const agentRef = z.uuid()
const label = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\p{C}]+$/u)
const text = z
  .string()
  .min(1)
  .max(65536)
  .refine((s) => !!s.trim() && !s.includes('\0'))
const path = z.string().min(1).max(32768)
const runId = z.uuid()
const command = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('status') }),
  z.strictObject({
    op: z.literal('groupTools'),
    groupId: z.string().regex(/^[0-9a-f]{32}$/),
    revision: z.number().int().positive(),
    mcp: mcpGrant.optional(),
  }),
  z.strictObject({ op: z.literal('mcpServers') }),
  z.strictObject({ op: z.literal('mcpTools'), server: serverName }),
  z.strictObject({ op: z.literal('confirmStopped'), id: z.uuid() }),
  z.strictObject({ op: z.literal('detectProgram'), label: z.string().max(40) }),
  z.strictObject({ op: z.literal('choose'), target: z.enum(['program', 'workspace']) }),
  z.strictObject({
    op: z.literal('register'),
    agentRef: agentRef.optional(),
    kind: z.enum(['codex', 'claude', 'acp']),
    source: z.enum(['cli', 'opencode', 'qoder', 'workbuddy', 'custom']),
    label,
    path,
    args: z.array(z.string().max(2048)).max(32).optional(),
    networkRef: z.enum(['direct', 'codex']),
    proxy: proxySchema.optional(),
  }),
  z.strictObject({
    op: z.literal('setProxy'),
    agentRef,
    revision: z.number().int().positive(),
    proxy: proxySchema,
  }),
  z.strictObject({
    op: z.literal('discover'),
    address: z.string().trim().min(1).max(2048),
    proxy: proxySchema.optional(),
  }),
  z.strictObject({
    op: z.literal('saveRemote'),
    agentRef: agentRef.optional(),
    discoveryRef: z.uuid(),
    label,
    alias: label,
    token: z.string().min(1).max(8192),
    proxy: proxySchema.optional(),
  }),
  z.strictObject({ op: z.enum(['probe', 'remove']), agentRef }),
  z.strictObject({
    op: z.literal('projectMode'),
    agentRef,
    revision: z.number().int().positive(),
    enabled: z.boolean(),
  }),
  z.strictObject({ op: z.literal('setEnabled'), agentRef, enabled: z.boolean() }),
  z.strictObject({ op: z.literal('setOutbound'), enabled: z.boolean() }),
  z.strictObject({ op: z.literal('workspace'), agentRef, path }),
  z.strictObject({ op: z.literal('trial'), agentRef, text }),
  z.strictObject({
    op: z.literal('decide'),
    runId,
    approvalId: z.uuid(),
    decision: z.enum(['allowOnce', 'deny']),
  }),
  z.strictObject({ op: z.enum(['cancel', 'query']), runId }),
  z.strictObject({ op: z.literal('supplement'), runId, text }),
  z.strictObject({
    op: z.literal('phoneGrant'),
    update: z.strictObject({
      id: z.string().min(1).max(256),
      boundAt: z.number().int(),
      revision: z.number().int().nonnegative(),
      grants: z
        .array(
          z.strictObject({
            targetId: z.string().min(1).max(256),
            mode: z.enum(['view', 'execute']),
          })
        )
        .max(128),
    }),
  }),
])
export function parseCommand(value: unknown): AgentCommand {
  const result = command.safeParse(value)
  if (!result.success) {
    throw Error('操作参数不完整，请核对输入')
  }
  return result.data
}
