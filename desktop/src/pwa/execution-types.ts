export type DisplayMessage = {
  user: boolean
  text: string
  activity?: {
    kind: 'command' | 'file' | 'image' | 'search' | 'tool'
    state: 'running' | 'completed' | 'failed' | 'declined'
    added?: number
    removed?: number
    count?: number
  }
}
