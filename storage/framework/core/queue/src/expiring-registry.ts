/**
 * Process-local entries for work that another process may finish.
 *
 * A function cannot travel to a worker, so a dispatcher keeps it in memory in
 * case the worker runs in the same process. When it does not, nothing in this
 * process ever hears that the work ended, and the entry would stay for good.
 * Entries are therefore dropped after a while, and the oldest go first when
 * there are too many.
 */
export interface ExpiringRegistryOptions<V> {
  max: number
  ttlMs: number
  /** Runs for an entry this registry drops, not for one that is deleted. */
  onDrop?: (key: string, value: V) => void
}

export class ExpiringRegistry<V> {
  private readonly entries = new Map<string, { value: V, expiresAt: number }>()

  constructor(private readonly options: ExpiringRegistryOptions<V>) {}

  get size(): number {
    return this.entries.size
  }

  /** `extraMs` keeps an entry longer, for work that is due later. */
  set(key: string, value: V, extraMs = 0): void {
    const now = Date.now()

    if (this.entries.size >= this.options.max) {
      for (const [id, entry] of this.entries) {
        if (entry.expiresAt <= now) this.drop(id)
      }

      while (this.entries.size >= this.options.max)
        this.drop(this.entries.keys().next().value!)
    }

    this.entries.set(key, { value, expiresAt: now + this.options.ttlMs + extraMs })
  }

  get(key: string): V | undefined {
    const entry = this.entries.get(key)

    if (entry && entry.expiresAt <= Date.now()) {
      this.drop(key)
      return undefined
    }

    return entry?.value
  }

  delete(key: string): void {
    this.entries.delete(key)
  }

  private drop(key: string): void {
    const entry = this.entries.get(key)
    this.entries.delete(key)
    if (entry) this.options.onDrop?.(key, entry.value)
  }
}
