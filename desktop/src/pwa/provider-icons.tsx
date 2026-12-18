import { OpenAiLogo, Waves } from '@phosphor-icons/react'

export type Provider = 'codex' | 'dsh'

export function providerName(provider?: Provider) {
  return provider === 'dsh' ? 'DeepSeek Harness' : 'Codex'
}

export function ProviderIcon({
  provider,
  size = 22,
  label,
}: {
  provider?: Provider
  size?: number
  label?: string
}) {
  const accessibility = label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true }
  return provider === 'dsh' ? (
    <Waves {...accessibility} size={size} />
  ) : (
    <OpenAiLogo {...accessibility} size={size} />
  )
}
