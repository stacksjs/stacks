import type { Ref } from '@stacksjs/stx'
import { onUnmounted, ref } from '@stacksjs/stx'
import type { QueryClient, QueryKey } from './useQuery'
import { queryClient as defaultQueryClient } from './useQuery'

export type PrefetchFetcher<T> = string | ((ctx: { signal: AbortSignal }) => Promise<T>)

export interface UsePrefetchOptions<T = unknown> {
  /** Hover intent delay in milliseconds before `onMouseEnter` triggers prefetch. Defaults to `65`. */
  delayMs?: number
  /** Deduplicate calls once prefetched or while in-flight. Defaults to `true`. */
  dedupe?: boolean
  /** Optional `QueryKey` to store/dedupe prefetched results directly in `queryClient`. */
  queryKey?: QueryKey
  /** Override the default `queryClient` instance (for tests or scoped clients). */
  client?: QueryClient
  /** Cache freshness window (ms) when paired with `queryKey` or local dedup. Defaults to `30_000`. */
  staleTime?: number
  /** Extra `RequestInit` options when `fetcherOrUrl` is a URL string. */
  fetchOptions?: RequestInit
  /** Optional IntersectionObserver `rootMargin` for `observe(el)`. Defaults to `'100px'`. */
  rootMargin?: string
  /** Optional IntersectionObserver `threshold` for `observe(el)`. Defaults to `0`. */
  threshold?: number | number[]
  /** Optional callback invoked when prefetch succeeds. */
  onSuccess?: (data: T) => void
  /** Optional callback invoked when prefetch fails. */
  onError?: (error: Error) => void
}

export interface UsePrefetchReturn<T = unknown> {
  /** Execute the prefetch (pass `true` to bypass deduplication). */
  prefetch: (force?: boolean) => Promise<T | undefined>
  /** Hover intent handler — schedules prefetch after `delayMs`. */
  onMouseEnter: () => void
  /** Cancels any pending hover delay timer scheduled by `onMouseEnter`. */
  onMouseLeave: () => void
  /** Focus handler — triggers prefetch immediately. */
  onFocus: () => void
  /** Observe a DOM element and prefetch when it enters the viewport. Returns a cleanup fn. */
  observe: (el: Element | null | undefined) => () => void
  /** Cancel pending hover timer and abort any in-flight prefetch request. */
  cancel: () => void
  isPrefetched: Ref<boolean>
  isPrefetching: Ref<boolean>
  data: Ref<T | undefined>
  error: Ref<Error | null>
}

async function runUrlFetch<T>(url: string, signal: AbortSignal, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, signal })
  if (!response.ok)
    throw new Error(`Prefetch failed with status ${response.status} for ${url}`)

  const contentType = response.headers.get('content-type') ?? ''
  if (contentType.includes('application/json'))
    return (await response.json()) as T

  return (await response.text()) as unknown as T
}

/**
 * Hover / focus / viewport prefetch composable with hover-intent delay,
 * deduplication, and optional `queryClient` cache integration.
 */
export function usePrefetch<T = unknown>(
  fetcherOrUrl: PrefetchFetcher<T>,
  options: UsePrefetchOptions<T> = {},
): UsePrefetchReturn<T> {
  const {
    delayMs = 65,
    dedupe = true,
    queryKey,
    client = defaultQueryClient,
    staleTime = 30_000,
    fetchOptions,
    rootMargin = '100px',
    threshold = 0,
    onSuccess,
    onError,
  } = options

  const isPrefetched = ref<boolean>(false) as Ref<boolean>
  const isPrefetching = ref<boolean>(false) as Ref<boolean>
  const data = ref<T | undefined>(undefined) as Ref<T | undefined>
  const error = ref<Error | null>(null) as Ref<Error | null>

  let hoverTimer: ReturnType<typeof setTimeout> | null = null
  let inflight: Promise<T | undefined> | null = null
  let controller: AbortController | null = null
  let prefetchedAt = 0
  const observerCleanups = new Set<() => void>()

  const executeFetch = (ctx: { signal: AbortSignal }): Promise<T> => {
    if (typeof fetcherOrUrl === 'string')
      return runUrlFetch<T>(fetcherOrUrl, ctx.signal, fetchOptions)

    return fetcherOrUrl(ctx)
  }

  function clearHoverTimer(): void {
    if (hoverTimer !== null) {
      clearTimeout(hoverTimer)
      hoverTimer = null
    }
  }

  async function prefetch(force = false): Promise<T | undefined> {
    if (!force && dedupe) {
      if (inflight)
        return inflight
      if (isPrefetched.value && (staleTime <= 0 || Date.now() - prefetchedAt < staleTime))
        return data.value
    }

    if (queryKey) {
      const existing = client.get<T>(queryKey)

      if (!force && dedupe && existing !== undefined) {
        const entry = client._entry<T>(queryKey)

        if (Date.now() - entry.updatedAt < staleTime) {
          data.value = existing
          isPrefetched.value = true
          prefetchedAt = entry.updatedAt
          return existing
        }
      }

      let ctrl: AbortController | null = null

      if (force) {
        if (controller)
          controller.abort()
        ctrl = new AbortController()
        controller = ctrl
      }

      isPrefetching.value = true
      error.value = null

      let p: Promise<T | undefined> | null = null
      p = (async (): Promise<T | undefined> => {
        try {
          if (force && ctrl) {
            const result = await executeFetch({ signal: ctrl.signal })
            if (ctrl.signal.aborted)
              return undefined

            client.set<T>(queryKey, result)
            data.value = result
            isPrefetched.value = true
            prefetchedAt = Date.now()
            onSuccess?.(result)
            return result
          }

          await client.prefetchQuery<T>(queryKey, executeFetch, { staleTime })
          const entry = client._entry<T>(queryKey)

          if (entry.error) {
            error.value = entry.error
            onError?.(entry.error)
            return undefined
          }

          data.value = entry.data

          if (entry.data !== undefined) {
            isPrefetched.value = true
            prefetchedAt = entry.updatedAt || Date.now()
            onSuccess?.(entry.data)
          }

          return entry.data
        }
        catch (err) {
          if (ctrl?.signal.aborted)
            return undefined

          const e = err instanceof Error ? err : new Error(String(err))
          error.value = e
          onError?.(e)
          return undefined
        }
        finally {
          if (ctrl) {
            if (controller === ctrl) {
              controller = null
              isPrefetching.value = false
              if (inflight === p)
                inflight = null
            }
          }
          else if (inflight === p) {
            isPrefetching.value = false
            inflight = null
          }
        }
      })()

      inflight = p
      return p
    }

    if (controller)
      controller.abort()
    const ctrl = new AbortController()
    controller = ctrl
    isPrefetching.value = true
    error.value = null

    let p: Promise<T | undefined> | null = null
    p = (async (): Promise<T | undefined> => {
      try {
        const result = await executeFetch({ signal: ctrl.signal })
        if (ctrl.signal.aborted)
          return undefined

        data.value = result
        isPrefetched.value = true
        prefetchedAt = Date.now()
        onSuccess?.(result)
        return result
      }
      catch (err) {
        if (ctrl.signal.aborted)
          return undefined

        const e = err instanceof Error ? err : new Error(String(err))
        error.value = e
        onError?.(e)
        return undefined
      }
      finally {
        if (controller === ctrl) {
          controller = null
          isPrefetching.value = false
          if (inflight === p)
            inflight = null
        }
      }
    })()

    inflight = p
    return p
  }

  function onMouseEnter(): void {
    clearHoverTimer()

    if (delayMs <= 0) {
      void prefetch()
      return
    }

    hoverTimer = setTimeout(() => {
      hoverTimer = null
      void prefetch()
    }, delayMs)
  }

  function onMouseLeave(): void {
    clearHoverTimer()
  }

  function onFocus(): void {
    clearHoverTimer()
    void prefetch()
  }

  function observe(el: Element | null | undefined): () => void {
    if (!el || typeof IntersectionObserver === 'undefined')
      return () => {}

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            void prefetch()
            cleanup()
            break
          }
        }
      },
      { rootMargin, threshold },
    )

    observer.observe(el)

    let active = true
    const cleanup = (): void => {
      if (!active) return

      active = false
      observer.disconnect()
      observerCleanups.delete(cleanup)
    }

    observerCleanups.add(cleanup)
    return cleanup
  }

  function cancel(): void {
    clearHoverTimer()

    if (controller) {
      controller.abort()
      controller = null
    }

    isPrefetching.value = false
    inflight = null
    for (const cleanup of Array.from(observerCleanups))
      cleanup()
    observerCleanups.clear()
  }

  try {
    onUnmounted(() => cancel())
  }
  catch {
    // Not in a component context
  }

  return {
    prefetch,
    onMouseEnter,
    onMouseLeave,
    onFocus,
    observe,
    cancel,
    isPrefetched,
    isPrefetching,
    data,
    error,
  }
}
