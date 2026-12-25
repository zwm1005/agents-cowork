export const states: Record<string, string>
export type Panel = {
  show: (id?: string) => Promise<void>
  refresh: (force?: boolean) => Promise<void>
  relabel: () => void
  destroy: () => void
}
export function mountWork(
  root: HTMLElement,
  request: (command: Record<string, unknown>) => Promise<unknown>,
  options: {
    interval: number
    analyze: (id: string, run: string) => Promise<unknown>
    stop: (id: string) => Promise<unknown>
    drafts?: Map<string, string>
    running?: Set<string>
    keepAnalysisOnDestroy?: boolean
  }
): Panel

export function activityLabel(progress: {phase: string; updated: number; elapsed: number; idle: number}, now?: number): string
