export type CloudStatus = {
  configured: boolean
  kind: 'none' | 'guest' | 'account' | 'expired'
  userId?: string
  deviceId?: string
  usedBytes?: number
  limitBytes?: number
  relayEnabled?: boolean
  expiresAt?: number | null
  loginAvailable?: boolean
  memoryOnly?: boolean
}

export type SignalRequest = {
  topic: string
  kind: 'invite' | 'discover' | 'link'
}

export type CloudBridge = {
  status(refresh?: boolean): Promise<CloudStatus>
  login(): Promise<CloudStatus>
  logout(): Promise<CloudStatus>
  signal(request: SignalRequest): Promise<{
    broker: string
    stun: string
    username: string
    password: string
    expiresAt: number
  }>
  turn(): Promise<{
    stun: string
    urls: string[]
    username: string
    credential: string
    expiresAt: number
  } | null>
}
