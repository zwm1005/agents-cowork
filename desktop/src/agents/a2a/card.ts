import { createHash } from 'node:crypto'
import { AGENT_CARD_PATH, AgentCard, type SecurityRequirement } from '@a2a-js/sdk'
import { z } from 'zod'
import { checkedHttpsUrl, readPublicCard } from './transport'

const identifier = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) =>
      value.trim() === value && !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(value)
  )
const schemeId = identifier.refine((s) => !['__proto__', 'constructor', 'prototype'].includes(s))
const securityScheme = z
  .strictObject({
    httpAuthSecurityScheme: z
      .object({
        scheme: identifier,
        bearerFormat: z.string().max(256).optional(),
      })
      .optional(),
    apiKeySecurityScheme: z.object({}).optional(),
    oauth2SecurityScheme: z.object({}).optional(),
    openIdConnectSecurityScheme: z.object({}).optional(),
    mtlsSecurityScheme: z.object({}).optional(),
  })
  .refine((scheme) => Object.keys(scheme).length === 1)
const modes = z.array(identifier).max(64)
const requirements = z
  .array(
    z.strictObject({
      schemes: z.record(schemeId, z.strictObject({ list: z.array(identifier).optional() })),
    })
  )
  .max(64)

// SDK 的反序列化会填默认值和转换类型。先验证原始字段，丢弃未使用的图标、
// 示例及扩展参数，任何卡片内容都不会触发二次请求。
const publicCard = z.object({
  name: identifier,
  description: z.string(),
  version: identifier,
  supportedInterfaces: z
    .array(
      z.object({
        url: z.string().min(1).max(2048),
        protocolBinding: identifier,
        protocolVersion: identifier,
        tenant: identifier.optional(),
      })
    )
    .min(1)
    .max(64),
  capabilities: z.object({
    extensions: z
      .array(
        z.object({
          uri: z.string().min(1),
          required: z.boolean().optional(),
        })
      )
      .optional(),
  }),
  securitySchemes: z.record(schemeId, securityScheme),
  securityRequirements: requirements,
  defaultInputModes: modes,
  defaultOutputModes: modes,
  skills: z
    .array(
      z.object({
        id: identifier,
        name: identifier,
        description: z.string(),
        tags: z.array(z.string()),
        inputModes: modes.optional(),
        outputModes: modes.optional(),
        securityRequirements: requirements.optional(),
      })
    )
    .min(1)
    .max(256),
})

function plain(types: string[], defaults: string[]) {
  return (types.length ? types : defaults).some((type) =>
    /^text\/plain(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(type)
  )
}

// 单个认证组合须可由一份 Bearer 凭据独立满足，不从并列要求中摘取一部分。
function singleScheme(requirement: SecurityRequirement) {
  const entries = Object.entries(requirement.schemes)
  if (entries.length === 1 && !entries[0][1].list.length) {
    return entries[0][0]
  }
}

function selectSkills(card: AgentCard) {
  if (new Set(card.skills.map((skill) => skill.id)).size !== card.skills.length) {
    throw Error('服务卡片含重复的技能标识')
  }
  const text = card.skills.filter(
    (skill) =>
      plain(skill.inputModes, card.defaultInputModes) &&
      plain(skill.outputModes, card.defaultOutputModes)
  )
  if (!text.length) {
    throw Error('服务未提供可用的纯文本技能')
  }
  for (const requirement of card.securityRequirements) {
    const bearerScheme = singleScheme(requirement)
    if (!bearerScheme) {
      continue
    }
    const scheme = card.securitySchemes[bearerScheme]?.scheme
    if (
      scheme?.$case !== 'httpAuthSecurityScheme' ||
      scheme.value.scheme.toLowerCase() !== 'bearer'
    ) {
      continue
    }
    const skills = text.filter(
      (skill) =>
        !skill.securityRequirements.length ||
        skill.securityRequirements.some((item) => singleScheme(item) === bearerScheme)
    )
    if (skills.length) {
      return { bearerScheme, format: scheme.value.bearerFormat, skills }
    }
  }
  throw Error('没有可用 HTTP Bearer 独立认证的文本技能')
}

function selectInterface(card: AgentCard, origin: string) {
  for (const item of card.supportedInterfaces) {
    if (item.protocolBinding !== 'JSONRPC' || item.protocolVersion !== '1.0') {
      continue
    }
    const endpoint = checkedHttpsUrl(item.url)
    if (endpoint.origin === origin) {
      return { endpoint: endpoint.href, tenant: item.tenant || undefined }
    }
  }
  throw Error('未找到同源的 A2A 1.0 JSONRPC 接口')
}

const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')

export function negotiateAgentCard(cardUrl: string, raw: unknown) {
  const source = checkedHttpsUrl(cardUrl)
  const parsed = publicCard.safeParse(raw)
  if (!parsed.success) {
    throw Error('服务卡片缺少必填内容或字段格式有误')
  }
  let card: AgentCard
  try {
    card = AgentCard.fromJSON(parsed.data)
  } catch {
    throw Error('A2A 服务卡片解析失败')
  }
  if (card.capabilities?.extensions.some((extension) => extension.required)) {
    throw Error('暂不支持服务要求的必需扩展')
  }
  const { endpoint, tenant } = selectInterface(card, source.origin)
  const { bearerScheme, format, skills } = selectSkills(card)
  const binding = {
    cardUrl: source.href,
    endpoint,
    tenant,
    protocolBinding: 'JSONRPC' as const,
    protocolVersion: '1.0' as const,
    bearerScheme,
  }
  // 完整摘要用于复检，绑定摘要只包含授权相关字段，改展示名不切换身份。
  return {
    ...binding,
    name: card.name,
    version: card.version,
    skills: skills.map(({ id, name }) => ({ id, name })),
    cardDigest: digest(raw),
    bindingDigest: digest({ ...binding, format, skillIds: skills.map(({ id }) => id).sort() }),
  }
}

export type DiscoveredAgent = ReturnType<typeof negotiateAgentCard>

export function cardAddress(address: string) {
  const source = checkedHttpsUrl(address.includes('://') ? address : 'https://' + address)
  if (source.pathname === '/') {
    source.pathname = '/' + AGENT_CARD_PATH
  }
  return source
}

export async function discoverAgentCard(
  address: string,
  signal?: AbortSignal,
  proxy?: string
): Promise<DiscoveredAgent> {
  const source = cardAddress(address)
  const body = await readPublicCard(source.href, signal, proxy)
  let raw: unknown
  try {
    raw = JSON.parse(body)
  } catch {
    throw Error('服务卡片不是有效的 JSON')
  }
  return negotiateAgentCard(source.href, raw)
}
