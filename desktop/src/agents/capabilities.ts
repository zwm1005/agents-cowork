import type { AgentInfo, Feature, RunRequest, TrustedContext } from './contracts'

export function intersectFeatures(...groups: (readonly Feature[])[]): Feature[] {
  return [...new Set(groups[0] ?? [])].filter((feature) =>
    groups.every((group) => group.includes(feature))
  )
}
export function visibleAgent(
  ctx: TrustedContext,
  info: AgentInfo,
  granted: readonly Feature[]
): AgentInfo {
  const local: Feature[] = ['start', 'stream', 'cancel', 'approval', 'resume', 'image']
  if (ctx.entry === 'phone') {
    local.push('history', 'steer', 'fork', 'shared')
  }
  const remote: Feature[] = [
    'start',
    'remoteText',
    'outboundConfirm',
    'taskQuery',
    'supplement',
    'cancel',
  ]
  const features = intersectFeatures(info.features, granted, info.kind === 'a2a' ? remote : local)
  return { agentRef: info.agentRef, kind: info.kind, label: info.label, features }
}
export function canStart(info: AgentInfo, req?: RunRequest) {
  const enabled = (feature: Feature) => info.features.includes(feature)
  if (!enabled('start') || (req && info.agentRef !== req.agentRef)) {
    return false
  }
  if (info.kind === 'a2a') {
    return (
      enabled('remoteText') &&
      enabled('outboundConfirm') &&
      (!req || (req.target === 'remoteText' && (!req.continuationRef || enabled('supplement'))))
    )
  }
  return (
    !req ||
    (req.target === 'local' &&
      (!req.sessionRef || enabled('resume')) &&
      (!req.imageRef || enabled('image')))
  )
}
