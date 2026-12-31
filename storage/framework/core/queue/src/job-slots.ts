/**
 * A worker's `--concurrency` slots.
 *
 * The loops used to claim a batch and wait for all of it before claiming
 * again, so one slow job kept every other slot, and every other queue, idle
 * until it finished. A slot is refilled as soon as its own job is done.
 */
export class JobSlots {
  private readonly running = new Set<Promise<void>>()

  /** `remaining` is how many more jobs the worker may start at all, when it has a limit. */
  constructor(
    private readonly size: number,
    private readonly onError: (error: unknown) => void,
    private readonly remaining: () => number = () => Number.POSITIVE_INFINITY,
  ) {}

  get free(): number {
    return Math.max(0, Math.min(this.size - this.running.size, this.remaining()))
  }

  /** Whether a job is running. */
  get busy(): boolean {
    return this.running.size > 0
  }

  start(task: () => Promise<unknown>): void {
    const slot = task().then(() => {}, this.onError).finally(() => { this.running.delete(slot) })
    this.running.add(slot)
  }

  /** Wait until a running job finishes, or `ms` at the longest when a slot is already free. */
  async idle(ms: number): Promise<void> {
    if (this.free === 0 && this.running.size > 0) {
      await Promise.race(this.running)
      return
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const pause = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms) })
    try { await Promise.race([pause, ...this.running]) }
    finally { clearTimeout(timer) }
  }

  /** Wait for everything still running. */
  async drain(): Promise<void> {
    while (this.running.size > 0)
      await Promise.all(this.running)
  }
}

/** `queues` starting at `from`, so a busy queue cannot keep the others waiting. */
export function rotate<T>(queues: readonly T[], from: number): Array<{ queue: T, next: number }> {
  return queues.map((_, offset) => {
    const index = (from + offset) % queues.length
    return { queue: queues[index]!, next: index + 1 }
  })
}
