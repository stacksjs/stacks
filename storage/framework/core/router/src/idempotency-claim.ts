/**
 * One request's hold on an `Idempotency-Key`.
 *
 * The hold is a short lease, so a process that dies leaves the key usable
 * again within a minute, and it is renewed for as long as the work runs, so a
 * slow handler keeps its key. Each hold has an owner: a request that outlived
 * its lease can neither overwrite nor release what a later one stored.
 */

export interface IdempotencyEntry<TResponse = unknown> {
  state: 'pending' | 'completed'
  fingerprint: string
  expiresAt: number
  /** Which request holds a pending entry. */
  owner?: string
  response?: TResponse
}

export interface IdempotencyEntryStore<TResponse = unknown> {
  get: (key: string) => Promise<IdempotencyEntry<TResponse> | null | undefined> | IdempotencyEntry<TResponse> | null | undefined
  set: (key: string, entry: IdempotencyEntry<TResponse>, ttlSeconds: number) => unknown
  /** Store the entry only when the key has none. Must be atomic in a store several processes share. */
  setIfAbsent?: (key: string, entry: IdempotencyEntry<TResponse>, ttlSeconds: number) => Promise<boolean> | boolean
  delete: (key: string) => unknown
}

export interface IdempotencyClaimOptions {
  /** How long a completed response is kept. */
  ttlSeconds: number
  /** How long the hold lasts between renewals. Default: 60. */
  leaseSeconds?: number
  now?: () => number
}

const DEFAULT_LEASE_SECONDS = 60

/** Keys held in this process, for stores that cannot claim one atomically. */
const localClaims = new WeakMap<object, Set<string>>()

function claimsFor(store: object): Set<string> {
  let claims = localClaims.get(store)
  if (!claims)
    localClaims.set(store, claims = new Set())
  return claims
}

export class IdempotencyClaim<TResponse = unknown> {
  readonly owner: string = crypto.randomUUID()
  private readonly leaseSeconds: number
  private readonly now: () => number
  private timer: ReturnType<typeof setInterval> | undefined
  private renewal: Promise<void> = Promise.resolve()
  private settled = false

  constructor(
    private readonly store: IdempotencyEntryStore<TResponse>,
    private readonly key: string,
    private readonly fingerprint: string,
    private readonly options: IdempotencyClaimOptions,
  ) {
    this.leaseSeconds = Math.max(1, Math.min(options.ttlSeconds, options.leaseSeconds ?? DEFAULT_LEASE_SECONDS))
    this.now = options.now ?? Date.now
  }

  private pending(): IdempotencyEntry<TResponse> {
    return { state: 'pending', fingerprint: this.fingerprint, owner: this.owner, expiresAt: this.now() + this.leaseSeconds * 1000 }
  }

  /** Take the key. `false` when another request has it. */
  async acquire(): Promise<boolean> {
    if (typeof this.store.setIfAbsent === 'function') {
      if (!await this.store.setIfAbsent(this.key, this.pending(), this.leaseSeconds))
        return false
    }
    else {
      const claims = claimsFor(this.store)
      if (claims.has(this.key))
        return false

      claims.add(this.key)

      try {
        if (await this.store.get(this.key)) {
          claims.delete(this.key)
          return false
        }

        await this.store.set(this.key, this.pending(), this.leaseSeconds)
      }
      catch (error) {
        claims.delete(this.key)
        throw error
      }
    }

    this.timer = setInterval(() => {
      this.renewal = this.renewal.then(() => this.renew()).catch(() => {
        // The store is unreachable. The next tick tries again within the lease.
      })
    }, this.leaseSeconds * 1000 / 3)

    this.timer.unref?.()
    return true
  }

  /**
   * This claim still owns the key in the store. An evicted or released key
   * (`!current`) is NOT owned — a delayed worker must never resurrect a dead
   * lock or overwrite a subsequent attempt's state.
   */
  private async owns(): Promise<boolean> {
    const current = await this.store.get(this.key)
    return Boolean(current && (current.owner === this.owner || (current.state === 'pending' && current.owner === undefined)))
  }

  private async renew(): Promise<void> {
    if (!this.settled && await this.owns() && !this.settled)
      await this.store.set(this.key, this.pending(), this.leaseSeconds)
  }

  private async settle(): Promise<void> {
    this.settled = true
    clearInterval(this.timer)
    // A renewal already writing must not land after the final write.
    await this.renewal
  }

  /** Give the key back, so the request can be made again. */
  async release(): Promise<void> {
    await this.settle()

    try {
      if (await this.owns())
        await this.store.delete(this.key)
    }
    finally {
      localClaims.get(this.store)?.delete(this.key)
    }
  }

  /** Keep the response, to answer every later request with this key. */
  async complete(response: TResponse): Promise<void> {
    await this.settle()

    try {
      if (await this.owns()) {
        await this.store.set(this.key, {
          state: 'completed',
          fingerprint: this.fingerprint,
          expiresAt: this.now() + this.options.ttlSeconds * 1000,
          response,
        }, this.options.ttlSeconds)
      }
    }
    finally {
      localClaims.get(this.store)?.delete(this.key)
    }
  }
}

/**
 * Claim a key, or return the entry another request left on it. `held` without
 * an entry means another request is claiming it right now.
 */
export async function claimIdempotencyKey<TResponse = unknown>(
  store: IdempotencyEntryStore<TResponse>,
  key: string,
  fingerprint: string,
  options: IdempotencyClaimOptions,
): Promise<{ claim: IdempotencyClaim<TResponse> } | { held: true, entry?: IdempotencyEntry<TResponse> }> {
  // Twice, because the holder may release between the refusal and the read.
  for (let attempt = 0; attempt < 2; attempt++) {
    const claim = new IdempotencyClaim(store, key, fingerprint, options)
    if (await claim.acquire())
      return { claim }

    const entry = await store.get(key)
    if (entry)
      return { held: true, entry }
  }
  return { held: true }
}
