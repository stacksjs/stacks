import type { MeterPolicy, MeterPolicyName, UsageEvaluation } from './policy'
import process from 'node:process'
import type { PeriodSpec } from './period'
import { daysBetween, nextPeriodStart, periodFor } from './period'
import { evaluate, graceCeiling, resolvePolicy } from './policy'

/**
 * Buffered usage counting for a hot path.
 *
 * The constraint that shapes this: it runs on ingest, the busiest endpoint a
 * service has. Metering must add ZERO database round-trips there. So `record`
 * and `admit` touch Maps and return, and a timer folds the accumulated deltas
 * into the store every ten seconds.
 *
 * The fold is additive on the database's side (see `sqlCounterStore`), and
 * its answer is the new durable total, which is how the in-memory view is
 * refreshed. Nothing reads the table to decide an event.
 *
 * A lost flush (SIGKILL, a crash) costs at most one flush interval of counts,
 * not the month, because the durable total already lives in the table.
 */

export interface CounterKey {
  owner: string
  meter: string
  /** `YYYY-MM` by default; `YYYY-MM-DD` or `YYYY-MM@DD` for daily or anchored counters. UTC. */
  period: string
}

export interface CounterDelta extends CounterKey {
  delta: number
}

export type SharedFailureMode = 'open' | 'closed'

export interface CountedAdmission {
  owner: string
  periods: string[]
  shared?: true
  quantity?: number
  block?: true
}

export interface CounterStore {
  /**
   * Add `delta` to the stored total, on the store's side rather than as a
   * read-modify-write, and answer the new total (or `null` if unknown).
   */
  add: (delta: CounterDelta) => Promise<number | null>
  /** The stored total; `0` when there is no row. */
  read: (key: CounterKey) => Promise<number>
  /** Stored totals for periods `from` to `to` inclusive (string order), for charts. Optional. */
  range?: (owner: string, meter: string, from: string, to: string) => Promise<Array<{ period: string, used: number }>>
}

export interface CounterOptions {
  store: CounterStore
  /** How often buffered deltas are folded into the store. `0` turns the timer off. Default 10 seconds. */
  flushMs?: number
  /** Flush on SIGTERM and SIGINT. Defaults to on whenever the timer is. */
  flushOnExit?: boolean
  now?: () => Date
  /** Told about a failed flush or read. Defaults to `console.error`. */
  onError?: (error: unknown, key: CounterKey) => void
  /**
   * How time is divided (stacksjs/stacks#3558): `'month'` (default), `'day'`,
   * `{ anchorDay }` for a billing cycle, or a function. A list records every
   * unit into each period in the same flush - `['month', 'day']` keeps a
   * monthly quota and a daily chart from one `record` - and decides
   * admissions against the first.
   */
  period?: PeriodSpec | readonly PeriodSpec[]
  /**
   * A store every process shares, for admissions that hold across processes
   * (stacksjs/stacks#3559). See `admitShared`. Without one, `admit` decides
   * from this process's own view, which N processes can each exhaust.
   */
  sharedStore?: SharedAdmissionStore
  /** Units a process takes from the shared store at once. Bigger is fewer round trips. Default 10. */
  leaseSize?: number
  /**
   * When the shared store cannot be reached: `'open'` falls back to this
   * process's own view, `'closed'` refuses. Default: open for policies that
   * never refuse (soft-ingest, overage), closed for the ones that do.
   */
  sharedFailure?: SharedFailureMode
  /**
   * How many consecutive failed flushes to re-queue a key's delta before
   * dropping it to keep memory bounded. Defaults to `0` (drop immediately).
   */
  maxFlushRetries?: number
  /** Maximum concurrent `store.add` calls inside a single `flush()`. Default 16. */
  maxFlushConcurrency?: number
  /** Maximum entries retained in the in-memory `known` totals cache. Default 100,000. */
  maxKnownKeys?: number
}

/**
 * The shared running totals behind `admitShared`: Redis (`redisAdmissionStore`)
 * or anything with the same two atomic operations.
 */
export interface SharedAdmissionStore {
  /** Atomically add `by` and answer the new total, creating the key at `by` with a TTL. */
  incrBy: (key: string, by: number, ttlSeconds: number) => Promise<number>
  /** Set the key to `value` only if it does not exist; answer whether it was set. */
  setIfAbsent: (key: string, value: number, ttlSeconds: number) => Promise<boolean>
}

export interface Admission extends UsageEvaluation {
  meter: string
  /** Whether to keep the event. Equal to `allowed`, named for the call site. */
  accept: boolean
  /**
   * The periods the units were counted in, when they were: what `release`
   * gives back from. `shared` marks units taken from the shared store, which
   * is where they go back to. `quantity` is how many are still held when the
   * admission took more than one (absent means one); `block` marks units taken
   * from the shared total directly rather than from this process's lease.
   * Plain data, so a process other than the one that admitted (a queue
   * worker finishing the work) can store it and release what went unspent.
   */
  counted?: CountedAdmission
}

export interface UsageCounter {
  /** Note `quantity` units. A Map lookup and an addition; never awaits. A null owner is not metered. */
  record: (owner: string | number | null | undefined, meter: string, quantity?: number) => void
  /**
   * What this process last knew the owner had used this period, plus anything
   * buffered since. Never queries. `null` means nothing is known yet, which a
   * caller should read as "no reason to act", not as zero.
   */
  usageOf: (owner: string | number | null | undefined, meter: string) => number | null
  /**
   * Decide one ingest event against `limit` and count it, in memory.
   * A kept event is counted under `meter`; a dropped one under
   * `droppedMeter(meter)`, so `used` stays "what we stored" while the 1-in-10
   * sequence still advances on every event received.
   */
  admit: (owner: string | number | null | undefined, meter: string, limit: number | null, policy?: MeterPolicy | MeterPolicyName, quantity?: number) => Admission
  /**
   * `admit`, against totals every process shares (`sharedStore`). A process
   * takes `leaseSize` units at a time with one atomic increment and spends them
   * without a round trip; a lease is cut at the policy's ceiling, so the
   * processes together never admit past it, and a process's first lease for an
   * account starts from the durable total, so a fresh process cannot re-admit
   * an account already over. Leased units not yet spent count as used until
   * `flush` hands them back.
   *
   * `quantity` admits that many units at once, all or none: for work whose
   * size is known before it runs (a batch of rows), so it cannot start and
   * then run past the limit. More than one unit is taken from the shared
   * total with one atomic increment, not from the lease, and handed straight
   * back when it would cross the ceiling.
   */
  admitShared: (owner: string | number | null | undefined, meter: string, limit: number | null, policy?: MeterPolicy | MeterPolicyName, quantity?: number) => Promise<Admission>
  /**
   * Give back the unit an admission counted, for work that then did not
   * happen: a request API admits before it runs, and a request that fails or
   * turns out to cost nothing should not be billed. It is taken from the
   * periods it was counted in, even after a period boundary, and with a shared
   * store it is returned to this process's lease (or to the shared total once
   * the lease is gone), so other processes may spend it. A refused admission,
   * or one released already, gives back nothing.
   *
   * `quantity` gives back only that many of the units an admission of more
   * than one took (the part of a batch that never ran); the rest stay counted
   * and a later call may give back more, never past what was taken.
   */
  release: (admission: Pick<Admission, 'meter' | 'accept' | 'counted'>, quantity?: number) => void
  /** Load the durable total so the first decisions after a restart are not made from zero. */
  prime: (owner: string | number, meter: string) => Promise<void>
  /** Fold buffered deltas into the store. Safe to call while `record` runs. */
  flush: () => Promise<void>
  /** The durable total plus anything buffered, for surfaces that may pay for a query. */
  read: (owner: string | number, meter: string, period?: string) => Promise<number>
  /**
   * Units counted in this process and not yet in the store (buffered, or
   * being written), one entry per owner, meter and period, optionally only
   * owners starting with `ownerPrefix`. Add them to stored rows read straight
   * from the database to report what `read` would, without a query per key.
   */
  buffered: (ownerPrefix?: string) => CounterDelta[]
  /**
   * Forget everything this process holds: buffered units, known totals,
   * leases and priming. Does not flush, and leased units are not handed back.
   * For tests that empty the store underneath a long-lived counter.
   */
  reset: () => void
  /** Stop the timer and the signal handlers. Does not flush. */
  stop: () => void
}

/** The meter that counts events an ingest policy dropped. */
export function droppedMeter(meter: string): string {
  return `${meter}.dropped`
}

const SEPARATOR = '\u0000'

/** How many units an admission takes: a positive whole number, one unless said otherwise. */
function admissionUnits(quantity: number | undefined): number {
  const units = quantity ?? 1
  if (!Number.isSafeInteger(units) || units < 1)
    throw new RangeError(`[hq:meter] An admission takes a positive whole number of units, not ${String(quantity)}.`)

  return units
}

// Keep the reason for refusing the candidate, but report only usage that
// actually accrued, including any overage already spent inside the grace.
function refused(evaluation: UsageEvaluation, used: number, meter: string): Admission {
  const result: Admission = { ...evaluation, used, allowed: false, accept: false, meter }
  if (result.limit !== null && used > result.limit)
    result.overage = used - result.limit
  else
    delete result.overage
  return result
}

function ownerId(owner: string | number | null | undefined): string | null {
  if (owner === null || owner === undefined)
    return null
  if (typeof owner === 'number')
    return Number.isFinite(owner) ? String(owner) : null

  return owner.length > 0 && !owner.includes(SEPARATOR) ? owner : null
}

function keyOf(key: CounterKey): string {
  return `${key.period}${SEPARATOR}${key.owner}${SEPARATOR}${key.meter}`
}

function parseKey(id: string): CounterKey {
  const [period, owner, meter] = id.split(SEPARATOR) as [string, string, string]
  return { owner, meter, period }
}

/**
 * The flushes to run on SIGTERM and SIGINT, for every counter in the process,
 * behind ONE listener per signal (on globalThis, so two copies of this
 * package share it).
 *
 * Listening for a signal replaces the runtime's default, which is to exit.
 * So once every flush settles, the listener looks at who else is listening:
 * nobody, and it takes itself off and re-raises the signal, so the process
 * ends as it would have; somebody (a server draining its requests), and
 * ending the process is theirs to do. With one listener per counter instead,
 * two counters each saw the other and waited for it, and SIGTERM ended
 * nothing.
 */
const EXIT_FLUSHES_KEY = Symbol.for('@stacksjs/hq:exit-flushes')
const SIGNALS = ['SIGTERM', 'SIGINT'] as const

function exitFlushes(): Set<() => Promise<void>> {
  const global = globalThis as Record<symbol, unknown>
  const existing = global[EXIT_FLUSHES_KEY] as Set<() => Promise<void>> | undefined
  if (existing)
    return existing

  const flushes = new Set<() => Promise<void>>()
  global[EXIT_FLUSHES_KEY] = flushes
  const onSignal = (signal: NodeJS.Signals): void => {
    void Promise.allSettled([...flushes].map(flush => flush())).then(() => {
      if (process.listenerCount(signal) > 1)
        return

      for (const name of SIGNALS) {
        try {
          process.off(name, onSignal)
        }
        catch { /* see below */ }
      }

      process.kill(process.pid, signal)
    })
  }

  for (const signal of SIGNALS) {
    try {
      process.on(signal, onSignal)
    }
    catch { /* not every runtime allows signal handlers */ }
  }

  return flushes
}

export function createCounter(options: CounterOptions): UsageCounter {
  const { store } = options
  const now = options.now ?? (() => new Date())
  const onError = options.onError ?? ((error, key) => {
    console.error('[hq:meter] counter store failed for', `${key.owner}/${key.meter}`, error instanceof Error ? error.message : error)
  })
  const flushMs = options.flushMs ?? 10_000

  /** Deltas not yet handed to the store. */
  const pending = new Map<string, number>()
  /** Deltas handed to the store whose answer has not come back. */
  const inFlight = new Map<string, number>()
  /** Last durable totals, refreshed by each flush's answer (bounded LRU). */
  const known = new Map<string, number>()
  const maxKnownKeys = Math.max(1, Math.floor(options.maxKnownKeys ?? 100_000))
  const setKnown = (id: string, total: number): void => {
    known.delete(id)

    while (known.size >= maxKnownKeys) {
      const oldest = known.keys().next().value
      if (oldest === undefined)
        break

      known.delete(oldest)
    }

    known.set(id, total)
  }
  const priming = new Map<string, Promise<void>>()

  const bump = (map: Map<string, number>, id: string, by: number): void => {
    const next = (map.get(id) ?? 0) + by
    if (next === 0)
      map.delete(id)
    else
      map.set(id, next)
  }

  const specs: readonly PeriodSpec[] = Array.isArray(options.period) ? options.period : [options.period as PeriodSpec | undefined ?? 'month']
  if (specs.length === 0)
    throw new Error('[hq:meter] A counter needs at least one period.')
  /** The period admissions are decided in: the first. */
  const current = (owner: string, meter: string, at: Date = now()): CounterKey => ({ owner, meter, period: periodFor(specs[0], at) })
  const currentPeriods = (at: Date = now()): string[] => [...new Set(specs.map(spec => periodFor(spec, at)))]

  function recordForPeriods(id: string, meter: string, periods: readonly string[], quantity = 1): void {
    for (const period of periods)
      bump(pending, keyOf({ owner: id, meter, period }), quantity)
  }

  function local(id: string): number | null {
    if (!known.has(id) && !pending.has(id) && !inFlight.has(id))
      return null

    return (known.get(id) ?? 0) + (inFlight.get(id) ?? 0) + (pending.get(id) ?? 0)
  }

  function record(owner: string | number | null | undefined, meter: string, quantity = 1): void {
    const id = ownerId(owner)
    if (id === null || !meter || !Number.isFinite(quantity) || quantity <= 0)
      return

    recordForPeriods(id, meter, currentPeriods(), quantity)
  }

  function usageOf(owner: string | number | null | undefined, meter: string): number | null {
    const id = ownerId(owner)
    return id === null ? null : local(keyOf(current(id, meter)))
  }

  function prime(owner: string | number, meter: string): Promise<void> {
    const id = ownerId(owner)
    if (id === null)
      return Promise.resolve()

    const key = current(id, meter)
    const keyId = keyOf(key)
    if (known.has(keyId))
      return Promise.resolve()

    let running = priming.get(keyId)

    if (!running) {
      running = readTotal(key, (total) => {
        // Cache only durable units. local() adds buffered units separately.
        if (priming.get(keyId) === running)
          setKnown(keyId, Number.isFinite(total) ? total : 0)
      })
        .then(() => undefined)
        .catch(error => onError(error, key))
        .finally(() => {
          if (priming.get(keyId) === running)
            priming.delete(keyId)
        })
      priming.set(keyId, running)
    }

    return running
  }

  function admit(owner: string | number | null | undefined, meter: string, limit: number | null, policy?: MeterPolicy | MeterPolicyName, quantity = 1): Admission {
    const units = admissionUnits(quantity)
    const id = ownerId(owner)
    // An event with no owner to bill is not metered, and never dropped for it.
    if (id === null)
      return { ...evaluate(0, null, policy), meter, accept: true }

    // Capture the timestamp and periods ONCE so record() and counted.periods
    // always refer to the exact same period(s) even across a midnight/month rollover.
    const at = now()
    const periods = currentPeriods(at)
    const primaryPeriod = periods[0]!
    const kept = local(keyOf({ owner: id, meter, period: primaryPeriod }))

    if (kept === null) {
      // First sight since boot: decide from zero now, learn the real total
      // behind the request. The next event sees it.
      void prime(id, meter)
      void prime(id, droppedMeter(meter))
    }

    const dropped = local(keyOf({ owner: id, meter: droppedMeter(meter), period: primaryPeriod })) ?? 0
    const candidate = (kept ?? 0) + units
    const ceiling = graceCeiling(limit, policy)
    const sequence = ceiling === null ? undefined : candidate + dropped - ceiling
    const evaluation = evaluate(candidate, limit, policy, sequence)

    recordForPeriods(id, evaluation.allowed ? meter : droppedMeter(meter), periods, units)
    if (!evaluation.allowed)
      return refused(evaluation, kept ?? 0, meter)

    return {
      ...evaluation,
      used: candidate,
      meter,
      accept: true,
      counted: { owner: id, periods, ...(units > 1 ? { quantity: units } : {}) },
    }
  }

  function release(admission: Pick<Admission, 'meter' | 'accept' | 'counted'>, quantity?: number): void {
    const counted = admission.counted
    if (!admission.accept || !counted)
      return

    const held = counted.quantity ?? 1
    const giveBack = quantity === undefined ? held : Math.min(held, Math.max(0, Math.floor(quantity)))
    if (!Number.isFinite(giveBack) || giveBack <= 0)
      return
    // Never more than was taken: once all of it is back, the admission holds nothing.
    if (giveBack === held)
      delete admission.counted
    else
      counted.quantity = held - giveBack
    for (const period of counted.periods)
      bump(pending, keyOf({ owner: counted.owner, meter: admission.meter, period }), -giveBack)
    // Units decided in this process alone never touched the shared total.
    if (!shared || !counted.shared)
      return

    const key: CounterKey = { owner: counted.owner, meter: admission.meter, period: counted.periods[0]! }
    const lease = counted.block ? undefined : leases.get(keyOf(key))

    if (lease) {
      lease.remaining += giveBack
      return
    }

    shared.incrBy(sharedKey(key), -giveBack, sharedTtl()).catch(error => onError(error, key))
  }

  /* ---------------------------------------------------------------------- */
  /* Shared admission (stacksjs/stacks#3559)                                */
  /* ---------------------------------------------------------------------- */

  const MAX_SHARED_PRIMED = 10_000
  const shared = options.sharedStore
  const leaseSize = Math.max(1, Math.floor(options.leaseSize ?? 10))
  /** Per key: units leased and not yet spent, and the shared total the last lease saw. */
  const leases = new Map<string, { remaining: number, total: number }>()
  const sharedPrimed = new Set<string>()
  const leasing = new Map<string, Promise<void>>()

  function markSharedPrimed(keyId: string): void {
    if (sharedPrimed.has(keyId))
      return

    while (sharedPrimed.size >= MAX_SHARED_PRIMED) {
      const oldest = sharedPrimed.values().next().value
      if (oldest === undefined)
        break

      sharedPrimed.delete(oldest)
    }

    sharedPrimed.add(keyId)
  }

  function pruneExpiredPeriods(activePeriods: readonly string[]): void {
    for (const id of known.keys()) {
      if (!activePeriods.some(period => id.startsWith(`${period}${SEPARATOR}`)))
        known.delete(id)
    }

    for (const id of sharedPrimed) {
      if (!activePeriods.some(period => id.startsWith(`${period}${SEPARATOR}`)))
        sharedPrimed.delete(id)
    }
  }

  // Keep existing keys for ordinary periods and meters (including owners
  // with colons). A colon in either outer field makes that format ambiguous.
  const sharedKey = (key: CounterKey): string => key.period.includes(':') || key.meter.includes(':')
    ? `hq:admit-v2:${JSON.stringify([key.period, key.owner, key.meter])}`
    : `hq:admit:${key.period}:${key.owner}:${key.meter}`
  const sharedTtl = (at: Date = now()): number => {
    const end = nextPeriodStart(specs[0], at)
    // A day past the period's end, so a late flush still finds its key.
    return end ? Math.max(60, Math.ceil((end.getTime() - at.getTime()) / 1000) + 86_400) : 40 * 86_400
  }

  async function primeShared(key: CounterKey, ttl: number): Promise<void> {
    const keyId = keyOf(key)
    if (sharedPrimed.has(keyId))
      return
    // Start the shared total from the durable one, so a process (or a Redis)
    // that restarts mid-period does not begin again from zero.
    const durable = await readTotal(key)
    await shared!.setIfAbsent(sharedKey(key), durable, ttl)
    markSharedPrimed(keyId)
  }

  async function takeUnits(key: string, units: number, ttl: number): Promise<number> {
    const total = await shared!.incrBy(key, units, ttl)
    if (!Number.isSafeInteger(total) || total < units)
      throw new RangeError('[hq:meter] Invalid shared usage total.')

    return total
  }

  async function takeLease(key: CounterKey, ceiling: number | null): Promise<void> {
    const keyId = keyOf(key)
    const skey = sharedKey(key)
    const ttl = sharedTtl()
    await primeShared(key, ttl)
    const total = await takeUnits(skey, leaseSize, ttl)
    const start = total - leaseSize
    // Cut at the ceiling: units past it are handed straight back.
    const usable = ceiling === null ? leaseSize : Math.max(0, Math.min(leaseSize, ceiling - start))
    if (usable < leaseSize)
      await shared!.incrBy(skey, usable - leaseSize, ttl)
    const lease = leases.get(keyId) ?? { remaining: 0, total: 0 }
    lease.remaining += usable
    lease.total = start + usable
    leases.set(keyId, lease)
  }

  /** Several units at once against the shared total: one increment, handed back whole when it crosses the ceiling. */
  async function admitBlock(id: string, meter: string, limit: number, resolved: MeterPolicy, units: number, periods: string[]): Promise<Admission> {
    const key: CounterKey = { owner: id, meter, period: periods[0]! }
    const keyId = keyOf(key)
    const ceiling = graceCeiling(limit, resolved)
    const ttl = sharedTtl()
    let total: number

    try {
      await primeShared(key, ttl)
      // Units this process leased and has not spent are reserved, not used:
      // hand them back first, or they count against the block. A request
      // that admitted its own unit, gave it back and then asked for its
      // batch whole was refused a block that exactly fit what was left.
      const lease = leases.get(keyId)

      if (lease && lease.remaining > 0 && !leasing.has(keyId)) {
        const unspent = lease.remaining
        lease.remaining = 0
        lease.total -= unspent

        try {
          await shared!.incrBy(sharedKey(key), -unspent, ttl)
        }
        catch (releaseErr) {
          // Roll back local lease accounting so unspent units are not leaked on error.
          lease.remaining += unspent
          lease.total += unspent
          throw releaseErr
        }
      }

      total = await takeUnits(sharedKey(key), units, ttl)
      if (ceiling !== null && total > ceiling)
        await shared!.incrBy(sharedKey(key), -units, ttl)
    }
    catch (error) {
      onError(error, key)
      if ((options.sharedFailure ?? 'closed') === 'open')
        return admit(id, meter, limit, resolved, units)

      const known = local(keyId) ?? 0
      return { ...evaluate(known, limit, resolved), allowed: false, accept: false, state: 'over', meter }
    }

    if (ceiling !== null && total > ceiling) {
      const used = total - units
      recordForPeriods(id, droppedMeter(meter), periods, units)
      return refused(evaluate(total, limit, resolved), used, meter)
    }

    recordForPeriods(id, meter, periods, units)
    return { ...evaluate(total, limit, resolved), allowed: true, used: total, meter, accept: true, counted: { owner: id, periods, shared: true, quantity: units, block: true } }
  }

  async function admitShared(owner: string | number | null | undefined, meter: string, limit: number | null, policy?: MeterPolicy | MeterPolicyName, quantity = 1): Promise<Admission> {
    const units = admissionUnits(quantity)
    const id = ownerId(owner)
    if (!shared || id === null)
      return admit(owner, meter, limit, policy, units)

    const resolved = resolvePolicy(policy)
    // Policies that never refuse gain nothing from coordination.
    if (resolved.kind === 'soft-ingest' || resolved.kind === 'overage' || limit === null || limit === undefined)
      return admit(owner, meter, limit, policy, units)

    // Snapshot periods once so the lease key, recorded delta, and counted.periods
    // stay consistent even if an async lease round-trip crosses a period boundary.
    const at = now()
    const periods = currentPeriods(at)
    if (units > 1)
      return admitBlock(id, meter, limit, resolved, units, periods)

    const key: CounterKey = { owner: id, meter, period: periods[0]! }
    const keyId = keyOf(key)
    const ceiling = graceCeiling(limit, resolved)

    let lease = leases.get(keyId)
    // Each round either reaches the ceiling or lets at least one waiter
    // spend a unit. A retry cap would refuse callers with quota left.
    while (!lease || lease.remaining === 0) {
      try {
        let running = leasing.get(keyId)

        if (!running) {
          running = takeLease(key, ceiling).finally(() => leasing.delete(keyId))
          leasing.set(keyId, running)
        }

        await running
      }
      catch (error) {
        onError(error, key)
        const failOpen = (options.sharedFailure ?? 'closed') === 'open'
        if (failOpen)
          return admit(owner, meter, limit, policy)

        const knownVal = local(keyId) ?? 0
        return { ...evaluate(knownVal, limit, resolved), allowed: false, accept: false, state: 'over', meter }
      }

      lease = leases.get(keyId)
      // If exhausted or at/above ceiling, stop retrying; otherwise loop iteratively if another waiter spent it.
      if (!lease || lease.remaining > 0 || (ceiling !== null && lease.total >= ceiling))
        break
    }

    // A lease is cut at the ceiling in force when it was taken. The limit can
    // fall since (a plan downgrade, a temporary quota increase ending): units
    // past the new ceiling go back to the shared total instead of being
    // spent, or a process would keep admitting up to the old limit.
    if (lease && lease.remaining > 0 && ceiling !== null && lease.total > ceiling) {
      const over = Math.min(lease.remaining, lease.total - ceiling)
      lease.remaining -= over
      lease.total -= over

      try {
        await shared.incrBy(sharedKey(key), -over, sharedTtl())
      }
      catch (error) {
        // Restore local count if returning excess to shared store failed;
        // do not admit past ceiling, let subsequent releaseLeases retry.
        lease.remaining += over
        lease.total += over
        onError(error, key)
        const used = Math.max(lease.total, local(keyId) ?? 0)
        const evaluation = evaluate(used + 1, limit, resolved)
        recordForPeriods(id, droppedMeter(meter), periods)
        return refused(evaluation, used, meter)
      }
    }

    if (!lease || lease.remaining === 0) {
      const used = Math.max(lease?.total ?? 0, local(keyId) ?? 0)
      const evaluation = evaluate(used + 1, limit, resolved)
      recordForPeriods(id, droppedMeter(meter), periods)
      return refused(evaluation, used, meter)
    }

    lease.remaining--
    const used = lease.total - lease.remaining
    const evaluation = evaluate(used, limit, resolved)
    recordForPeriods(id, meter, periods)
    return { ...evaluation, allowed: true, used, meter, accept: true, counted: { owner: id, periods, shared: true } }
  }

  /** Hand unspent leased units back, so they stop counting as used elsewhere. */
  async function releaseLeases(): Promise<void> {
    if (!shared)
      return

    const ttl = sharedTtl()
    const entries = [...leases.entries()]
    await runBounded(entries, maxFlushConcurrency, async ([keyId, lease]) => {
      if (lease.remaining === 0)
        return

      const giveBack = lease.remaining
      lease.remaining = 0

      try {
        await shared.incrBy(sharedKey(parseKey(keyId)), -giveBack, ttl)
      }
      catch (error) {
        // Restore unspent lease units so a subsequent flush retries releasing them (no leak).
        lease.remaining += giveBack
        onError(error, parseKey(keyId))
      }
    })

    for (const [keyId, lease] of leases) {
      if (lease.remaining === 0 && !leasing.has(keyId))
        leases.delete(keyId)
    }
  }

  const flushRetries = new Map<string, number>()
  const MAX_FLUSH_RETRIES = Math.max(0, Math.floor(options.maxFlushRetries ?? 0))
  const MAX_REQUEUE_KEYS = 100_000
  const maxFlushConcurrency = Math.max(1, Math.floor(options.maxFlushConcurrency ?? 16))
  let generation = 0
  const reads = new Map<string, { active: number }>()
  let activeFlush: Promise<void> | null = null
  let flushPendingAgain = false

  async function runBounded<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
    if (items.length === 0)
      return

    let cursor = 0
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const index = cursor++
        await worker(items[index]!)
      }
    })
    await Promise.all(workers)
  }

  async function runFlushPass(): Promise<void> {
    const started = generation
    await releaseLeases()
    if (generation !== started)
      return

    const periods = currentPeriods()

    if (pending.size === 0) {
      pruneExpiredPeriods(periods)
      return
    }
    // Snapshot and clear first, then re-queue failed deltas up to a bounded
    // retry budget so transient DB errors/lock timeouts do not drop billable
    // usage while sustained outages still keep memory strictly bounded.
    const batch = [...pending.entries()]
    pending.clear()

    for (const [id, delta] of batch) {
      reads.delete(id)
      bump(inFlight, id, delta)
    }

    await runBounded(batch, maxFlushConcurrency, async ([id, delta]) => {
      if (generation !== started)
        return

      const key = parseKey(id)

      try {
        const total = await store.add({ ...key, delta })
        if (generation !== started)
          return

        flushRetries.delete(id)
        if (typeof total === 'number' && Number.isFinite(total))
          setKnown(id, total)
        else
          setKnown(id, (known.get(id) ?? 0) + delta)
      }
      catch (error) {
        if (generation !== started)
          return

        onError(error, key)
        const attempts = (flushRetries.get(id) ?? 0) + 1

        if (attempts <= MAX_FLUSH_RETRIES && (pending.has(id) || pending.size < MAX_REQUEUE_KEYS)) {
          flushRetries.set(id, attempts)
          bump(pending, id, delta)
        }
        else {
          flushRetries.delete(id)
        }
      }
      finally {
        if (generation === started)
          bump(inFlight, id, -delta)
      }
    })

    // Totals and priming state for a period that has ended will never be asked for again.
    if (generation === started)
      pruneExpiredPeriods(periods)
  }

  async function flush(): Promise<void> {
    if (activeFlush) {
      flushPendingAgain = true
      await activeFlush
      return
    }

    const run = (async () => {
      do {
        flushPendingAgain = false
        await runFlushPass()
      } while (flushPendingAgain && (pending.size > 0 || leases.size > 0))
    })()

    activeFlush = run

    try {
      await run
    }
    finally {
      activeFlush = null
    }
  }

  // The store may have committed an in-flight write before acknowledging
  // it. Wait for that write and retry if another flush crossed the read.
  async function readTotal(key: CounterKey, onDurable?: (total: number) => void): Promise<number> {
    const id = keyOf(key)

    while (true) {
      while (inFlight.has(id) && activeFlush)
        await activeFlush
      const readers = reads.get(id) ?? { active: 0 }
      reads.set(id, readers)
      readers.active++

      try {
        const buffered = pending.get(id) ?? 0
        const total = await store.read(key)

        if (reads.get(id) === readers) {
          onDurable?.(total)
          return total + buffered
        }
      }
      finally {
        readers.active--
        if (!readers.active && reads.get(id) === readers)
          reads.delete(id)
      }
    }
  }

  async function read(owner: string | number, meter: string, period?: string): Promise<number> {
    const id = ownerId(owner)
    if (id === null)
      return 0

    const key = { owner: id, meter, period: period ?? current(id, meter).period }

    try {
      return await readTotal(key)
    }
    catch (error) {
      onError(error, key)
      return local(keyOf(key)) ?? 0
    }
  }

  let timer: ReturnType<typeof setInterval> | undefined

  if (flushMs > 0) {
    timer = setInterval(() => {
      void flush()
    }, flushMs)
    // Never hold the process open for a counter.
    if (typeof timer === 'object' && timer && 'unref' in timer)
      (timer as { unref: () => void }).unref()
  }

  const exitHooks = options.flushOnExit ?? flushMs > 0
  // A clean shutdown should not lose the last window. Best effort: if the
  // write cannot finish before the process goes, the loss is one interval.
  if (exitHooks)
    exitFlushes().add(flush)

  function stop(): void {
    if (timer !== undefined)
      clearInterval(timer)
    timer = undefined
    if (exitHooks)
      exitFlushes().delete(flush)
  }

  function buffered(ownerPrefix = ''): CounterDelta[] {
    const totals = new Map<string, number>()

    for (const map of [pending, inFlight]) {
      for (const [id, delta] of map)
        totals.set(id, (totals.get(id) ?? 0) + delta)
    }

    const out: CounterDelta[] = []

    for (const [id, delta] of totals) {
      const key = parseKey(id)
      if (delta !== 0 && key.owner.startsWith(ownerPrefix))
        out.push({ ...key, delta })
    }

    return out
  }

  function reset(): void {
    generation++
    reads.clear()
    flushRetries.clear()
    priming.clear()
    pending.clear()
    inFlight.clear()
    known.clear()
    leases.clear()
    sharedPrimed.clear()
  }

  return { record, usageOf, admit, admitShared, release, prime, flush, read, buffered, reset, stop }
}

/** A `CounterStore` held in memory, for tests and for local development. */
export function createMemoryCounterStore(): CounterStore & { totals: () => CounterDelta[] } {
  const totals = new Map<string, number>()
  return {
    async add(delta) {
      const next = (totals.get(keyOf(delta)) ?? 0) + delta.delta
      totals.set(keyOf(delta), next)
      return next
    },
    async read(key) {
      return totals.get(keyOf(key)) ?? 0
    },
    async range(owner, meter, from, to) {
      return [...totals.entries()]
        .map(([id, used]) => ({ ...parseKey(id), used }))
        .filter(row => row.owner === owner && row.meter === meter && row.period >= from && row.period <= to)
        .map(({ period, used }) => ({ period, used }))
        .sort((a, b) => (a.period < b.period ? -1 : 1))
    },
    totals: () => [...totals.entries()].map(([id, delta]) => ({ ...parseKey(id), delta })),
  }
}

/**
 * Per-day totals for one owner and meter, `from` to `to` inclusive, with the
 * days that recorded nothing as zero: a usage chart from a counter that
 * records into daily periods (`period: ['month', 'day']`).
 */
export async function dailyTotals(store: CounterStore, owner: string | number, meter: string, from: Date | string, to: Date | string): Promise<Array<{ day: string, used: number }>> {
  if (!store.range)
    throw new Error('[hq:meter] This counter store cannot read a range of periods.')

  const days = daysBetween(from, to)
  if (days.length === 0)
    return []

  const rows = await store.range(String(owner), meter, days[0]!, days[days.length - 1]!)
  const byDay = new Map(rows.filter(row => /^\d{4}-\d{2}-\d{2}$/.test(row.period)).map(row => [row.period, row.used]))
  return days.map(day => ({ day, used: byDay.get(day) ?? 0 }))
}

/** A `SharedAdmissionStore` in memory: one process, for tests and development. */
export function createMemoryAdmissionStore(): SharedAdmissionStore & { value: (key: string) => number | undefined } {
  const values = new Map<string, number>()
  return {
    async incrBy(key, by) {
      const next = (values.get(key) ?? 0) + by
      values.set(key, next)
      return next
    },
    async setIfAbsent(key, value) {
      if (values.has(key))
        return false

      values.set(key, value)
      return true
    },
    value: key => values.get(key),
  }
}

/** What `redisAdmissionStore` needs: Bun's `RedisClient`, or anything that sends a command. */
export interface RedisCommandClient {
  send: (command: string, args: string[]) => Promise<unknown>
}

const INCRBY_WITH_TTL_LUA = [
  'local total = redis.call(\'INCRBY\', KEYS[1], ARGV[1])',
  'if redis.call(\'TTL\', KEYS[1]) < 0 then',
  '  redis.call(\'EXPIRE\', KEYS[1], ARGV[2])',
  'end',
  'return total',
].join('\n')

/**
 * A `SharedAdmissionStore` over Redis: an atomic Lua script (`INCRBY` +
 * conditional `EXPIRE` when `TTL < 0`) for the running total so a crash or
 * race never leaves an immortal key, and `SET NX EX` to prime it. Hand it
 * Bun's client:
 *
 * ```ts
 * import { RedisClient } from 'bun'
 * const counter = createCounter({ store, sharedStore: redisAdmissionStore(new RedisClient(process.env.REDIS_URL)) })
 * ```
 */
export function redisAdmissionStore(client: RedisCommandClient, options: { prefix?: string } = {}): SharedAdmissionStore {
  const prefix = options.prefix ?? ''
  return {
    async incrBy(key, by, ttlSeconds) {
      const fullKey = `${prefix}${key}`
      const delta = Math.trunc(by)
      const ttl = String(Math.max(1, Math.ceil(ttlSeconds)))

      try {
        return Number(await client.send('EVAL', [INCRBY_WITH_TTL_LUA, '1', fullKey, String(delta), ttl]))
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!/unknown command|noscript|not supported/i.test(message))
          throw error

        const total = Number(await client.send('INCRBY', [fullKey, String(delta)]))
        const currentTtl = Number(await client.send('TTL', [fullKey]))
        if (currentTtl < 0 || total === delta)
          await client.send('EXPIRE', [fullKey, ttl])
        return total
      }
    },
    async setIfAbsent(key, value, ttlSeconds) {
      const answer = await client.send('SET', [`${prefix}${key}`, String(Math.trunc(value)), 'NX', 'EX', String(Math.max(1, Math.ceil(ttlSeconds)))])
      return answer === 'OK'
    },
  }
}
