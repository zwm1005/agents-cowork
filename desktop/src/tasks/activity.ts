import { z } from 'zod'

// 只允许固定阶段与秒数通过消息通道。模型原文、命令参数、路径和线程编号留在本机。
export const livePhase = z.enum([
  'starting',
  'reading',
  'analyzing',
  'command',
  'editing',
  'tool',
  'approval',
  'replying',
  'testing',
])
export const phase = livePhase.or(z.enum(['replied', 'draft', 'stopped', 'failed', 'waiting']))
export type LivePhase = z.infer<typeof livePhase>
export type Phase = z.infer<typeof phase>
const seconds = z.number().int().min(0).max(86400)
export const pulse = z
  .strictObject({ phase, elapsed: seconds, idle: seconds })
  .refine((v) => v.idle <= v.elapsed)
export type Pulse = z.infer<typeof pulse>
export type Received = Pulse & { receivedAt: number }
export type OnStage = (phase: LivePhase) => void

// 心跳和真实活动分开计时。只在执行器存活期间发心跳，持续输出按阶段合并。
export class Activity {
  private start?: number
  private active = 0
  private last = 0
  private stage: LivePhase = 'starting'
  private timer?: ReturnType<typeof setTimeout>
  private ended = false
  constructor(private send?: (data: Pulse) => void) {}
  private report(value: Phase) {
    clearTimeout(this.timer)
    const now = Date.now()
    const secondsSince = (at: number) => Math.max(0, Math.min(86400, Math.floor((now - at) / 1000)))
    this.last = now
    if (!this.ended) {
      this.timer = setTimeout(() => this.report(this.stage), 15000)
      this.timer.unref?.()
    }
    try {
      this.send?.({
        phase: value,
        elapsed: secondsSince(this.start ?? now),
        idle: secondsSince(this.active),
      })
    } catch {
      // 上报失败不能中断实际执行。
    }
  }
  update: OnStage = (value) => {
    if (this.ended || !this.send) {
      return
    }
    const now = Date.now()
    this.active = now
    const previous = this.stage
    this.stage = value
    if (this.start === undefined) {
      this.start = now
      this.report(value)
    } else if (previous !== value) {
      const delay = this.last + 1500 - now
      if (delay <= 0 || value === 'approval' || previous === 'approval') {
        this.report(value)
      } else {
        clearTimeout(this.timer)
        this.timer = setTimeout(() => this.report(this.stage), delay)
        this.timer.unref?.()
      }
    }
  }
  finish(value: Exclude<Phase, LivePhase>) {
    if (this.ended) {
      return
    }
    this.ended = true
    if (this.start !== undefined) {
      this.active = Date.now()
      this.report(value)
    }
  }
}
export function progressInfo(value?: Received) {
  if (!value) {
    return undefined
  }
  const { receivedAt, ...data } = value
  const age = Math.max(0, Math.floor((Date.now() - receivedAt) / 1000))
  return { ...data, age, stale: age >= 45 && livePhase.safeParse(data.phase).success }
}
