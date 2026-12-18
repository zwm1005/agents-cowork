import type { AutoInput } from '../protocol'

type Job = { request: AutoInput; controller: AbortController }
export type StopReason = 'cancel' | 'revoke' | 'switch' | 'quit'

// 同群私信顺序处理，不同群使用独立队列并行执行。
export class TaskExecutor {
  private jobs = new Set<Job>()
  private tails = new Map<string, Promise<void>>()
  get size() {
    return this.jobs.size
  }
  run<T>(
    request: AutoInput,
    work: (signal: AbortSignal) => Promise<T>,
    stopped: (reason: StopReason) => T
  ) {
    const job = { request, controller: new AbortController() }
    const { signal } = job.controller
    this.jobs.add(job)
    const previous = this.tails.get(request.room) ?? Promise.resolve()
    const result = previous.then(async () => {
      try {
        signal.throwIfAborted()
        const value = await work(signal)
        signal.throwIfAborted()
        return value
      } catch (error) {
        if (signal.aborted) {
          return stopped(signal.reason)
        }
        throw error
      } finally {
        this.jobs.delete(job)
      }
    })
    const tail = result.then(
      () => {},
      () => {}
    )
    this.tails.set(request.room, tail)
    void tail.then(() => {
      if (this.tails.get(request.room) === tail) {
        this.tails.delete(request.room)
      }
    })
    return result
  }
  stop(reason: StopReason, match: (q: AutoInput) => boolean) {
    let count = 0
    for (const { request, controller } of this.jobs) {
      if (!controller.signal.aborted && match(request)) {
        controller.abort(reason)
        count++
      }
    }
    return count
  }
}
