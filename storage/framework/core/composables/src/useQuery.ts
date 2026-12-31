import type { Ref } from '@stacksjs/stx'
import { onUnmounted, ref } from '@stacksjs/stx'

/**
 * useQuery / useMutation / queryClient (stacksjs/stacks#1939 — Phase A).
 *
 * Cache + dedup + invalidation primitives. Mirrors TanStack Query shape
 * so adopters transfer immediately.
 */

export type QueryKey = readonly unknown[]

/**
 * Stable serialization with sorted object keys and type tags so values
 * like `Date`, `RegExp`, `BigInt`, `undefined`, and `NaN` never collide
 * (`new Date(1)` vs `new Date(2)` previously both serialized to `{}`).
 */
function stableStringify(value: unknown): string {
  if (value === undefined) return '"__stx_undefined__"'
  if (value === null) return 'null'
  if (typeof value === 'bigint') return `"__stx_bigint__:${value.toString()}"`

  if (typeof value === 'number') {
    if (Number.isNaN(value)) return '"__stx_nan__"'
    if (!Number.isFinite(value)) return value > 0 ? '"__stx_inf__"' : '"__stx_ninf__"'

    return JSON.stringify(value)
  }

  if (typeof value !== 'object') return JSON.stringify(value)

  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isNaN(ms) ? '"__stx_date__:invalid"' : `"__stx_date__:${value.toISOString()}"`
  }

  if (value instanceof RegExp) return `"__stx_regexp__:${value.toString()}"`
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`

  const keys = Object.keys(value as Record<string, unknown>).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(',')}}`
}

function hashKey(key: QueryKey): string {
  return stableStringify(key)
}

interface CacheEntry<T = unknown> {
  key: QueryKey
  hash: string
  data: T | undefined
  error: Error | null
  updatedAt: number
  status: 'idle' | 'fetching' | 'success' | 'error'
  inflight: Promise<T> | null
  /** Active AbortController for the in-flight fetch (used by cancelQueries). */
  controller: AbortController | null
  /** Set by invalidate() — subscribers refetch on next notify when true. */
  invalidated: boolean
  /** Monotonic counter bumped by invalidate() so stale in-flight fetches don't overwrite cache. */
  invalidationVersion: number
  subscribers: Set<() => unknown>
}

// Invoke immediately so abort signals are available synchronously. A throw
// before the fetcher returns a promise still follows normal rejection cleanup.
async function invokeFetcher<T>(fetcher: (ctx: { signal: AbortSignal }) => Promise<T>, signal: AbortSignal): Promise<T> {
  return fetcher({ signal })
}

export interface PrefetchQueryOptions {
  /** Skip prefetching if cached data is younger than `staleTime` ms. Default `0`. */
  staleTime?: number
}

export interface QueryDocumentLike {
  readonly visibilityState: DocumentVisibilityState
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void
}

/**
 * Matcher for `invalidate`. Either a `QueryKey` (prefix match, the common
 * case) or a predicate run against every cached key (stacksjs/stacks#1939
 * Phase B) — e.g. invalidate everything tagged a given entity:
 * `invalidate({ predicate: k => k.includes('judges') })`.
 */
export type QueryMatcher = QueryKey | { predicate: (key: QueryKey) => boolean }

export interface CreateQueryClientOptions {
  /**
   * How long (ms) a cache entry survives after its LAST subscriber
   * unsubscribes before it's garbage-collected. `Infinity` disables
   * auto-GC (entries live until `clear()`/`gc()`). Default 5 minutes.
   */
  gcTime?: number
}

/**
 * Central cache. Hold one per app (the default `queryClient` export)
 * or create scoped ones for tests.
 */
export interface QueryClient {
  /** Read the cached value for `key`, or undefined if not cached. */
  get: <T = unknown>(key: QueryKey) => T | undefined
  /** Write the cached value for `key`. Accepts a value or updater fn. */
  set: <T = unknown>(key: QueryKey, value: T | ((old: T | undefined) => T)) => void
  /**
   * Invalidate matching cached keys (prefix or predicate). Subscribers of
   * matched keys refetch.
   */
  invalidate: (matcher: QueryMatcher) => Promise<void>
  /**
   * Warm the cache ahead of time without mounting a subscriber.
   * Respects `staleTime`, dedupes in-flight fetches, and never throws.
   */
  prefetchQuery: <T = unknown>(
    key: QueryKey,
    fetcher: (ctx: { signal: AbortSignal }) => Promise<T>,
    options?: PrefetchQueryOptions,
  ) => Promise<void>
  /**
   * Cancel in-flight fetches for matching keys (or all queries when `matcher` is omitted)
   * using their `AbortController`.
   */
  cancelQueries: (matcher?: QueryMatcher) => Promise<void>
  /** Remove every cache entry. Mostly for tests. */
  clear: () => void
  /**
   * Garbage-collect now: drop every entry with no subscribers and no
   * in-flight fetch. Returns the number removed. Auto-GC (gcTime) calls
   * this implicitly; exposed for deterministic control + manual sweeps.
   */
  gc: () => number
  /** Internal: subscribe to changes for a key. Returns unsubscribe fn. */
  _subscribe: (hash: string, fn: () => unknown) => () => void
  /** Internal: get-or-create the entry for a key. */
  _entry: <T = unknown>(key: QueryKey) => CacheEntry<T>
  /** Internal: notify subscribers of a key that data changed. */
  _notify: (hash: string) => void
  /** Internal: schedule GC for an unsubscribed entry once any in-flight fetch settles. */
  _scheduleGc: (hash: string) => void
}

export function createQueryClient(options: CreateQueryClientOptions = {}): QueryClient {
  const entries = new Map<string, CacheEntry>()
  const gcTime = options.gcTime ?? 5 * 60 * 1000
  const gcTimers = new Map<string, ReturnType<typeof setTimeout>>()

  function collectable(e: CacheEntry): boolean {
    return e.subscribers.size === 0 && e.inflight === null
  }

  function removeIfCollectable(hash: string): void {
    const e = entries.get(hash)
    if (e && collectable(e)) entries.delete(hash)
    gcTimers.delete(hash)
  }

  function scheduleGc(hash: string): void {
    const existing = gcTimers.get(hash)
    if (existing) clearTimeout(existing)
    if (!Number.isFinite(gcTime)) return

    if (gcTime <= 0) {
      removeIfCollectable(hash)
      return
    }

    const t = setTimeout(() => removeIfCollectable(hash), gcTime)
    ;(t as { unref?: () => void }).unref?.()
    gcTimers.set(hash, t)
  }

  function cancelGc(hash: string): void {
    const t = gcTimers.get(hash)
    if (t) { clearTimeout(t); gcTimers.delete(hash) }
  }

  function entry<T>(key: QueryKey): CacheEntry<T> {
    const hash = hashKey(key)
    let e = entries.get(hash) as CacheEntry<T> | undefined

    if (!e) {
      e = {
        key,
        hash,
        data: undefined,
        error: null,
        updatedAt: 0,
        status: 'idle',
        inflight: null,
        controller: null,
        invalidated: false,
        invalidationVersion: 0,
        subscribers: new Set(),
      }
      entries.set(hash, e as CacheEntry)
    }

    return e
  }

  function notify(hash: string): void {
    const e = entries.get(hash)
    if (!e) return

    for (const fn of e.subscribers) fn()
  }

  function prefixMatches(prefix: QueryKey, candidate: QueryKey): boolean {
    if (prefix.length > candidate.length) return false

    for (let i = 0; i < prefix.length; i++) {
      if (stableStringify(prefix[i]) !== stableStringify(candidate[i])) return false
    }

    return true
  }

  return {
    get<T>(key: QueryKey): T | undefined {
      const hash = hashKey(key)
      return entries.get(hash)?.data as T | undefined
    },

    set<T>(key: QueryKey, value: T | ((old: T | undefined) => T)): void {
      const e = entry<T>(key)
      const next = typeof value === 'function' ? (value as (old: T | undefined) => T)(e.data) : value
      // A completed write supersedes any earlier query or prefetch.
      const previous = e.controller
      e.controller = null
      e.inflight = null
      e.data = next
      e.updatedAt = Date.now()
      e.status = 'success'
      e.error = null
      e.invalidated = false
      previous?.abort()
      notify(e.hash)
    },

    async invalidate(matcher: QueryMatcher): Promise<void> {
      const matches: (key: QueryKey) => boolean = Array.isArray(matcher)
        ? (key: QueryKey) => prefixMatches(matcher as QueryKey, key)
        : (matcher as { predicate: (key: QueryKey) => boolean }).predicate
      const refetches: Promise<void>[] = []

      for (const e of entries.values()) {
        if (!matches(e.key)) continue
        // Remain stale even for staleTime: Infinity after a cancelled refetch.
        e.updatedAt = Number.NEGATIVE_INFINITY
        e.invalidated = true
        e.invalidationVersion += 1

        if (e.inflight) {
          // A fetch is currently in flight with stale pre-invalidation data.
          // Wait for it to settle, then await the fresh refetch kicked off by
          // its `.finally()` notification (or trigger subscribers if none started).
          const staleInflight = e.inflight
          const followUp = staleInflight
            .catch(() => {})
            .then(async () => {
              if (e.inflight && e.inflight !== staleInflight) {
                await e.inflight.catch(() => {})
                return
              }

              if (e.invalidated && e.status !== 'fetching') {
                const retryPromises: Promise<void>[] = []

                for (const fn of e.subscribers) {
                  const res: unknown = fn()
                  if (res && typeof (res as { then?: unknown }).then === 'function')
                    retryPromises.push(res as Promise<void>)
                }

                if (retryPromises.length > 0)
                  await Promise.all(retryPromises)
              }
            })
          refetches.push(followUp)
          continue
        }

        for (const fn of e.subscribers) {
          const result: unknown = fn()

          if (result && typeof (result as { then?: unknown }).then === 'function') {
            refetches.push(result as Promise<void>)
          }
        }
      }

      await Promise.all(refetches)
    },

    async prefetchQuery<T>(
      key: QueryKey,
      fetcher: (ctx: { signal: AbortSignal }) => Promise<T>,
      prefetchOptions: PrefetchQueryOptions = {},
    ): Promise<void> {
      const e = entry<T>(key)
      const staleTime = prefetchOptions.staleTime ?? 0

      if (e.data !== undefined && Date.now() - e.updatedAt < staleTime)
        return

      if (e.inflight) {
        try { await e.inflight }
        catch { /* prefetch swallows errors */ }
        return
      }

      cancelGc(e.hash)
      const controller = new AbortController()
      const startVersion = e.invalidationVersion
      e.controller = controller
      e.status = 'fetching'

      const p = invokeFetcher(fetcher, controller.signal)
        .then((result) => {
          if (controller.signal.aborted || e.controller !== controller)
            return result

          if (e.invalidationVersion !== startVersion) {
            // Invalidated mid-flight: do not write stale data or clear `invalidated`.
            e.status = e.data !== undefined ? 'success' : 'idle'
            return result
          }

          e.data = result
          e.error = null
          e.updatedAt = Date.now()
          e.status = 'success'
          e.invalidated = false
          return result
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted || e.controller !== controller)
            return undefined as T

          if (e.invalidationVersion !== startVersion) {
            e.status = e.data !== undefined ? 'success' : 'idle'
            return undefined as T
          }

          e.error = err instanceof Error ? err : new Error(String(err))
          e.status = 'error'
          e.invalidated = false
          throw e.error
        })
        .finally(() => {
          if (e.controller === controller) {
            e.controller = null
            e.inflight = null
            notify(e.hash)
          }

          if (e.subscribers.size === 0 && e.inflight === null)
            scheduleGc(e.hash)
        })

      if (e.controller === controller) {
        e.inflight = p
        notify(e.hash)
      }

      try { await p }
      catch { /* prefetch intentionally never throws */ }
    },

    async cancelQueries(matcher?: QueryMatcher): Promise<void> {
      const matches: (key: QueryKey) => boolean = matcher === undefined
        ? () => true
        : Array.isArray(matcher)
          ? (key: QueryKey) => prefixMatches(matcher as QueryKey, key)
          : (matcher as { predicate: (key: QueryKey) => boolean }).predicate

      for (const e of entries.values()) {
        if (!matches(e.key)) continue

        if (e.controller) {
          const ctrl = e.controller
          e.controller = null
          e.inflight = null
          e.status = e.data !== undefined ? 'success' : 'idle'
          e.invalidated = false
          ctrl.abort()
          notify(e.hash)
          if (e.subscribers.size === 0)
            scheduleGc(e.hash)
        }
      }
    },

    clear(): void {
      for (const e of entries.values()) {
        if (e.controller) {
          e.controller.abort()
          e.controller = null
        }
      }

      for (const t of gcTimers.values()) clearTimeout(t)
      gcTimers.clear()
      entries.clear()
    },

    gc(): number {
      let removed = 0

      for (const [hash, e] of entries) {
        if (collectable(e)) {
          entries.delete(hash)
          cancelGc(hash)
          removed++
        }
      }

      return removed
    },

    _subscribe(hash: string, fn: () => unknown): () => void {
      const e = entries.get(hash)
      if (!e) return () => {}
      cancelGc(hash)
      e.subscribers.add(fn)
      return () => {
        e.subscribers.delete(fn)
        if (e.subscribers.size === 0) scheduleGc(hash)
      }
    },

    _entry: entry as <T>(key: QueryKey) => CacheEntry<T>,
    _notify: notify,
    _scheduleGc: scheduleGc,
  }
}

/** Default app-wide client. Tests should pass their own via `client:`. */
export const queryClient: QueryClient = createQueryClient()

export interface UseQueryOptions<T> {
  queryKey: QueryKey
  queryFn: (ctx: { signal: AbortSignal }) => Promise<T>
  /** Serve cached data for N ms before triggering a background refetch. */
  staleTime?: number
  /** If false, don't auto-fetch. Caller must call refetch() manually. */
  enabled?: boolean
  /**
   * Refetch when the window regains focus (stacksjs/stacks#1939 Phase B).
   * Only refetches if the cached data is stale per `staleTime`. Default false.
   */
  refetchOnFocus?: boolean
  /**
   * Refetch when the network reconnects (the `online` event). Only refetches
   * if stale. Default false.
   */
  refetchOnReconnect?: boolean
  /**
   * Refetch automatically every N milliseconds, or `false` to disable.
   */
  refetchInterval?: number | false
  /**
   * When `refetchInterval` is active, continue polling while the document
   * tab is hidden (`visibilityState === 'hidden'`). Defaults to `false`.
   */
  refetchIntervalInBackground?: boolean
  /**
   * Event target for the focus/online listeners. Defaults to the global
   * `window`. Inject a target in non-DOM environments (and tests).
   */
  window?: EventTarget
  /**
   * Document target for visibility checks when `refetchInterval` is used.
   * Defaults to global `document`.
   */
  document?: QueryDocumentLike
  /** Override the default global client (mostly for tests). */
  client?: QueryClient
}

export interface UseQueryResult<T> {
  data: Ref<T | undefined>
  error: Ref<Error | null>
  /** True on the very first fetch (no cached data yet). */
  isLoading: Ref<boolean>
  /** True whenever a fetch is in-flight (incl. background revalidation). */
  isFetching: Ref<boolean>
  /** Force a fresh fetch, bypassing staleTime. */
  refetch: () => Promise<void>
  /** Stop listening for cache updates (for ad-hoc usage). */
  unsubscribe: () => void
}

/**
 * Reactive query with cache + dedup + stale-while-revalidate.
 */
export function useQuery<T>(opts: UseQueryOptions<T>): UseQueryResult<T> {
  const client = opts.client ?? queryClient
  const staleTime = opts.staleTime ?? 0
  const enabled = opts.enabled ?? true

  const e = client._entry<T>(opts.queryKey)

  const data = ref<T | undefined>(e.data) as Ref<T | undefined>
  const error = ref<Error | null>(e.error) as Ref<Error | null>
  const isLoading = ref<boolean>(e.data === undefined && enabled)
  const isFetching = ref<boolean>(false)

  function sync(): void {
    if (unsubscribed) return

    data.value = e.data
    error.value = e.error
    isFetching.value = e.status === 'fetching'
    isLoading.value = e.data === undefined && isFetching.value
  }

  async function doFetch(force: boolean): Promise<void> {
    if (unsubscribed) return

    if (!force) {
      const fresh = e.data !== undefined && Date.now() - e.updatedAt < staleTime

      if (fresh) {
        sync()
        return
      }
    }

    if (e.inflight) {
      sync()
      try { await e.inflight }
      catch { /* error already on entry */ }
      sync()
      return
    }

    const controller = new AbortController()
    const startVersion = e.invalidationVersion
    e.controller = controller
    e.status = 'fetching'

    const p = invokeFetcher(opts.queryFn, controller.signal)
      .then((result) => {
        if (controller.signal.aborted || e.controller !== controller)
          return result

        if (e.invalidationVersion !== startVersion) {
          // Invalidated while in-flight: do not overwrite cache with stale data
          // and keep `invalidated = true` so `.finally()` triggers a fresh refetch.
          e.status = e.data !== undefined ? 'success' : 'idle'
          return result
        }

        e.data = result
        e.error = null
        e.updatedAt = Date.now()
        e.status = 'success'
        e.invalidated = false
        return result
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || e.controller !== controller)
          return undefined as T

        if (e.invalidationVersion !== startVersion) {
          e.status = e.data !== undefined ? 'success' : 'idle'
          return undefined as T
        }

        e.error = err instanceof Error ? err : new Error(String(err))
        e.status = 'error'
        e.invalidated = false
        throw e.error
      })
      .finally(() => {
        if (e.controller === controller) {
          e.controller = null
          e.inflight = null
          client._notify(e.hash)
        }

        if (e.subscribers.size === 0 && e.inflight === null)
          client._scheduleGc(e.hash)
      })

    if (e.controller === controller) {
      e.inflight = p
      client._notify(e.hash)
    }

    try { await p }
    catch { /* surfaced via error ref */ }
    sync()
  }

  const unsubscribeCache = client._subscribe(e.hash, () => {
    if (e.invalidated && enabled && e.status !== 'fetching') {
      // Return the Promise so `client.invalidate()` can await the refetch.
      return doFetch(true)
    }

    sync()
    return undefined
  })

  const target: EventTarget | undefined = opts.window
    ?? (typeof window !== 'undefined' ? window : undefined)
  const winListeners: Array<[string, () => void]> = []

  if (target && enabled) {
    const onWake = (): void => { if (e.status !== 'fetching') void doFetch(false) }
    if (opts.refetchOnFocus) winListeners.push(['focus', onWake])
    if (opts.refetchOnReconnect) winListeners.push(['online', onWake])
    for (const [evt, fn] of winListeners) target.addEventListener(evt, fn)
  }

  const docTarget: QueryDocumentLike | undefined = opts.document
    ?? (typeof document !== 'undefined' ? document : undefined)
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let unsubscribed = false

  const intervalMs = typeof opts.refetchInterval === 'number' && opts.refetchInterval > 0
    ? opts.refetchInterval
    : false
  const allowBackground = opts.refetchIntervalInBackground === true

  function stopInterval(): void {
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  function startInterval(): void {
    if (unsubscribed || !enabled || intervalMs === false)
      return
    if (!allowBackground && docTarget && docTarget.visibilityState === 'hidden')
      return
    if (pollTimer !== null)
      return

    pollTimer = setInterval(() => {
      if (unsubscribed) return
      if (!allowBackground && docTarget && docTarget.visibilityState === 'hidden')
        return

      if (e.status !== 'fetching')
        void doFetch(true)
    }, intervalMs)
  }

  const onVisibilityChange = (): void => {
    if (unsubscribed || !enabled || intervalMs === false || allowBackground || !docTarget)
      return

    if (docTarget.visibilityState === 'hidden') {
      stopInterval()
    }
    else if (docTarget.visibilityState === 'visible') {
      if (e.status !== 'fetching')
        void doFetch(false)
      startInterval()
    }
  }

  if (enabled && intervalMs !== false) {
    startInterval()
    if (!allowBackground && docTarget)
      docTarget.addEventListener('visibilitychange', onVisibilityChange)
  }

  function unsubscribe(): void {
    if (unsubscribed) return

    unsubscribed = true
    isFetching.value = false
    isLoading.value = false
    stopInterval()
    if (!allowBackground && docTarget && intervalMs !== false)
      docTarget.removeEventListener('visibilitychange', onVisibilityChange)
    unsubscribeCache()

    if (target) {
      for (const [evt, fn] of winListeners) target.removeEventListener(evt, fn)
    }
  }

  try {
    onUnmounted(() => unsubscribe())
  }
  catch {
    // Not in a component context
  }

  if (enabled) void doFetch(false)
  else sync()

  return {
    data,
    error,
    isLoading,
    isFetching,
    refetch: () => doFetch(true),
    unsubscribe,
  }
}

export interface UseMutationOptions<TData, TVars, TCtx = unknown> {
  mutationFn: (vars: TVars) => Promise<TData>
  /** Runs before mutationFn. Return a context value passed to onError/onSettled. */
  onMutate?: (vars: TVars) => Promise<TCtx> | TCtx
  onSuccess?: (data: TData, vars: TVars, ctx: TCtx | undefined) => void | Promise<void>
  onError?: (error: Error, vars: TVars, ctx: TCtx | undefined) => void | Promise<void>
  onSettled?: (data: TData | undefined, error: Error | null, vars: TVars, ctx: TCtx | undefined) => void | Promise<void>
}

export interface UseMutationResult<TData, TVars> {
  data: Ref<TData | undefined>
  error: Ref<Error | null>
  isPending: Ref<boolean>
  /** Fire-and-forget. Errors surface via the `error` ref + `onError`. */
  mutate: (vars: TVars) => void
  /** Awaitable variant. Rejects on failure. */
  mutateAsync: (vars: TVars) => Promise<TData>
  reset: () => void
}

/**
 * Reactive write-side primitive. Pairs with `useQuery` via
 * `queryClient.invalidate(...)` inside `onSettled` for the canonical
 * optimistic-with-rollback pattern.
 */
export function useMutation<TData, TVars = void, TCtx = unknown>(
  opts: UseMutationOptions<TData, TVars, TCtx>,
): UseMutationResult<TData, TVars> {
  const data = ref<TData | undefined>(undefined) as Ref<TData | undefined>
  const error = ref<Error | null>(null) as Ref<Error | null>
  const isPending = ref<boolean>(false)
  const pending = new Set<number>()
  let latest = 0

  async function run(vars: TVars): Promise<TData> {
    const id = ++latest
    pending.add(id)
    isPending.value = true
    error.value = null
    let ctx: TCtx | undefined
    let result: TData | undefined
    let failure: Error | null = null

    try {
      try {
        if (opts.onMutate) ctx = await opts.onMutate(vars)
        result = await opts.mutationFn(vars)
      }
      catch (err: unknown) {
        failure = err instanceof Error ? err : new Error(String(err))
        if (id === latest) error.value = failure
        await opts.onError?.(failure, vars, ctx)
        throw failure
      }

      if (id === latest) data.value = result
      await opts.onSuccess?.(result, vars, ctx)
      return result
    }
    finally {
      try {
        await opts.onSettled?.(result, failure, vars, ctx)
      }
      finally {
        if (pending.delete(id) && pending.size === 0)
          isPending.value = false
      }
    }
  }

  return {
    data,
    error,
    isPending,
    mutate(vars: TVars): void {
      void run(vars).catch(() => { /* surfaced via error ref */ })
    },
    mutateAsync: run,
    reset(): void {
      latest++
      pending.clear()
      data.value = undefined
      error.value = null
      isPending.value = false
    },
  }
}
