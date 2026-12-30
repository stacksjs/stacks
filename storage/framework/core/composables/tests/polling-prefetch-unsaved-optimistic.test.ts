import { describe, expect, it, mock } from 'bun:test'
import { ref } from '@stacksjs/stx'
import { useForm } from '../src/useForm'
import { useOptimistic } from '../src/useOptimistic'
import { usePoll, type PollDocumentLike } from '../src/usePoll'
import { usePrefetch } from '../src/usePrefetch'
import { createQueryClient, useQuery } from '../src/useQuery'
import { useUnsavedChanges, type UnsavedChangesWindowLike } from '../src/useUnsavedChanges'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function createMockDocument(initial: DocumentVisibilityState = 'visible'): PollDocumentLike & {
  setVisibility: (state: DocumentVisibilityState) => void
  listenerCount: () => number
} {
  let state: DocumentVisibilityState = initial
  const listeners = new Set<EventListenerOrEventListenerObject>()
  return {
    get visibilityState() { return state },
    addEventListener(type, fn) {
      if (type === 'visibilitychange') listeners.add(fn)
    },
    removeEventListener(type, fn) {
      if (type === 'visibilitychange') listeners.delete(fn)
    },
    setVisibility(next) {
      state = next
      const evt = new Event('visibilitychange')
      for (const fn of listeners) {
        if (typeof fn === 'function') fn(evt)
        else fn.handleEvent(evt)
      }
    },
    listenerCount() { return listeners.size },
  }
}

function createMockWindow(confirmResult = true): UnsavedChangesWindowLike & {
  dispatchBeforeUnload: () => { defaultPrevented: boolean, returnValue: unknown }
  listenerCount: () => number
  confirmCalls: string[]
} {
  const listeners = new Set<EventListenerOrEventListenerObject>()
  const confirmCalls: string[] = []
  return {
    confirmCalls,
    addEventListener(type, fn) {
      if (type === 'beforeunload') listeners.add(fn)
    },
    removeEventListener(type, fn) {
      if (type === 'beforeunload') listeners.delete(fn)
    },
    confirm(msg?: string) {
      confirmCalls.push(msg ?? '')
      return confirmResult
    },
    dispatchBeforeUnload() {
      let defaultPrevented = false
      const evt: any = {
        preventDefault() { defaultPrevented = true },
        returnValue: undefined,
      }
      for (const fn of listeners) {
        if (typeof fn === 'function') fn(evt)
        else fn.handleEvent(evt)
      }
      return { defaultPrevented, returnValue: evt.returnValue }
    },
    listenerCount() { return listeners.size },
  }
}

// ============================================================================
// 1. usePoll
// ============================================================================

describe('usePoll', () => {
  it('polls repeatedly, supports pause/resume/trigger/stop and immediate: false', async () => {
    let calls = 0
    const poll = usePoll(() => { calls++ }, 25, { immediate: false, pauseOnHidden: false })

    expect(poll.isPolling.value).toBe(false)
    expect(calls).toBe(0)

    await poll.trigger()
    expect(calls).toBe(1)
    expect(poll.isPolling.value).toBe(false)

    poll.resume()
    expect(poll.isPolling.value).toBe(true)
    await sleep(65)
    expect(calls).toBeGreaterThanOrEqual(3)

    poll.pause()
    expect(poll.isPolling.value).toBe(false)
    const pausedAt = calls
    await sleep(60)
    expect(calls).toBe(pausedAt)

    poll.stop()
    poll.resume() // stopped poller cannot restart
    expect(poll.isPolling.value).toBe(false)
  })

  it('pauses automatically when document becomes hidden and resumes/triggers when visible', async () => {
    const doc = createMockDocument('visible')
    let calls = 0

    const poll = usePoll(() => { calls++ }, 25, { document: doc, pauseOnHidden: true })
    await sleep(10)
    expect(calls).toBe(1)
    expect(poll.isPolling.value).toBe(true)

    doc.setVisibility('hidden')
    expect(poll.isPolling.value).toBe(false)
    const countWhileHidden = calls
    await sleep(65)
    expect(calls).toBe(countWhileHidden)

    doc.setVisibility('visible')
    expect(poll.isPolling.value).toBe(true)
    await sleep(10)
    expect(calls).toBeGreaterThan(countWhileHidden)

    poll.stop()
    expect(doc.listenerCount()).toBe(0)
  })

  it('applies exponential backoff on consecutive errors and resets errorCount on recovery', async () => {
    const timestamps: number[] = []
    let shouldFail = true

    const poll = usePoll(() => {
      timestamps.push(Date.now())
      if (shouldFail)
        throw new Error('network down')
    }, 20, {
      backoff: true,
      maxIntervalMs: 80,
      pauseOnHidden: false,
    })

    // Wait for initial tick (t0), 1st backoff (~40ms -> t1), 2nd backoff (~80ms -> t2)
    await sleep(160)
    expect(poll.errorCount.value).toBeGreaterThanOrEqual(2)
    expect(timestamps.length).toBeGreaterThanOrEqual(3)
    const firstGap = timestamps[1]! - timestamps[0]!
    const secondGap = timestamps[2]! - timestamps[1]!
    // Second gap (capped at 80ms) should be noticeably larger than first gap (~40ms)
    expect(secondGap).toBeGreaterThan(firstGap)

    // Recover on manual trigger -> errorCount resets to 0
    shouldFail = false
    await poll.trigger()
    expect(poll.errorCount.value).toBe(0)

    poll.stop()
  })
})

// ============================================================================
// 2. useQuery upgrades (refetchInterval, prefetchQuery, cancelQueries)
// ============================================================================

describe('useQuery upgrades', () => {
  it('supports refetchInterval with visibility-aware pausing unless refetchIntervalInBackground is true', async () => {
    const c = createQueryClient()
    const doc = createMockDocument('visible')
    let count = 0

    const q = useQuery({
      queryKey: ['metrics'],
      queryFn: async () => ++count,
      refetchInterval: 25,
      refetchIntervalInBackground: false,
      document: doc,
      client: c,
    })

    await sleep(65)
    expect(count).toBeGreaterThanOrEqual(2)

    doc.setVisibility('hidden')
    const hiddenCount = count
    await sleep(70)
    expect(count).toBe(hiddenCount)

    doc.setVisibility('visible')
    await sleep(35)
    expect(count).toBeGreaterThan(hiddenCount)

    q.unsubscribe()
    const afterUnsub = count
    await sleep(60)
    expect(count).toBe(afterUnsub)
    expect(doc.listenerCount()).toBe(0)
  })

  it('continues polling while hidden when refetchIntervalInBackground is true', async () => {
    const c = createQueryClient()
    const doc = createMockDocument('hidden')
    let count = 0

    const q = useQuery({
      queryKey: ['bg-metrics'],
      queryFn: async () => ++count,
      refetchInterval: 20,
      refetchIntervalInBackground: true,
      document: doc,
      client: c,
    })

    await sleep(75)
    expect(count).toBeGreaterThanOrEqual(3)
    q.unsubscribe()
  })

  it('queryClient.prefetchQuery() warms cache, respects staleTime, dedupes, and swallows errors', async () => {
    const c = createQueryClient()
    const fn = mock(async () => ({ items: [1, 2, 3] }))

    await c.prefetchQuery(['items'], fn, { staleTime: 60_000 })
    expect(fn).toHaveBeenCalledTimes(1)
    expect(c.get(['items'])).toEqual({ items: [1, 2, 3] })

    // Fresh cache -> skipped
    await c.prefetchQuery(['items'], fn, { staleTime: 60_000 })
    expect(fn).toHaveBeenCalledTimes(1)

    // Subsequent useQuery serves prefetched data immediately without refetching
    const q = useQuery({ queryKey: ['items'], queryFn: fn, staleTime: 60_000, client: c })
    expect(q.data.value).toEqual({ items: [1, 2, 3] })
    expect(q.isLoading.value).toBe(false)
    expect(fn).toHaveBeenCalledTimes(1)
    q.unsubscribe()

    // Prefetch error does not throw unhandled rejection
    await expect(
      c.prefetchQuery(['broken'], async () => { throw new Error('offline') }),
    ).resolves.toBeUndefined()
  })

  it('queryClient.cancelQueries() aborts in-flight AbortSignals cleanly without corrupting cached data', async () => {
    const c = createQueryClient()
    c.set(['users'], ['cached-user'])

    let abortedA = false
    let abortedB = false

    const qA = useQuery({
      queryKey: ['users'],
      queryFn: ({ signal }) => new Promise<string[]>((resolve, reject) => {
        signal.addEventListener('abort', () => {
          abortedA = true
          reject(new DOMException('Aborted', 'AbortError'))
        })
        setTimeout(() => resolve(['fresh-user']), 100)
      }),
      client: c,
    })

    const qB = useQuery({
      queryKey: ['posts'],
      queryFn: ({ signal }) => new Promise<string[]>((resolve, reject) => {
        signal.addEventListener('abort', () => {
          abortedB = true
          reject(new DOMException('Aborted', 'AbortError'))
        })
        setTimeout(() => resolve(['fresh-post']), 100)
      }),
      client: c,
    })

    expect(qA.isFetching.value).toBe(true)
    expect(qB.isFetching.value).toBe(true)

    // Cancel only ['users']
    await c.cancelQueries(['users'])
    expect(abortedA).toBe(true)
    expect(abortedB).toBe(false)
    expect(qA.isFetching.value).toBe(false)
    expect(qA.error.value).toBeNull()
    expect(qA.data.value).toEqual(['cached-user'])

    // Cancel all remaining queries
    await c.cancelQueries()
    expect(abortedB).toBe(true)
    expect(qB.isFetching.value).toBe(false)

    qA.unsubscribe()
    qB.unsubscribe()
  })
})

// ============================================================================
// 3. usePrefetch
// ============================================================================

describe('usePrefetch', () => {
  it('delays hover prefetch, cancels on mouse leave, triggers immediately on focus, and deduplicates', async () => {
    const fetcher = mock(async () => ({ title: 'Post 1' }))
    const pf = usePrefetch(fetcher, { delayMs: 35, staleTime: 60_000 })

    // Hover and leave before delayMs -> never fetches
    pf.onMouseEnter()
    await sleep(10)
    pf.onMouseLeave()
    await sleep(45)
    expect(fetcher).toHaveBeenCalledTimes(0)
    expect(pf.isPrefetched.value).toBe(false)

    // Hover long enough -> fetches once
    pf.onMouseEnter()
    await sleep(55)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(pf.isPrefetched.value).toBe(true)
    expect(pf.data.value).toEqual({ title: 'Post 1' })

    // Focus after already prefetched -> deduped
    pf.onFocus()
    await sleep(10)
    expect(fetcher).toHaveBeenCalledTimes(1)

    // Force bypasses dedup
    await pf.prefetch(true)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('integrates with queryClient via queryKey and supports observe() viewport prefetching', async () => {
    const c = createQueryClient()
    const fetcher = mock(async () => ({ id: 42, name: 'Stacks' }))

    const pf = usePrefetch(fetcher, {
      queryKey: ['project', 42],
      client: c,
      staleTime: 60_000,
    })

    // Mock IntersectionObserver to verify observe()
    let observerCallback: IntersectionObserverCallback | undefined
    let disconnected = false
    const origIO = globalThis.IntersectionObserver
    ;(globalThis as any).IntersectionObserver = class {
      constructor(cb: IntersectionObserverCallback) { observerCallback = cb }
      observe() {}
      disconnect() { disconnected = true }
    }

    try {
      const stop = pf.observe({} as Element)
      expect(observerCallback).toBeDefined()
      observerCallback!([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
      await sleep(15)

      expect(fetcher).toHaveBeenCalledTimes(1)
      expect(pf.isPrefetched.value).toBe(true)
      expect(c.get(['project', 42])).toEqual({ id: 42, name: 'Stacks' })
      expect(disconnected).toBe(true)
      stop()
    }
    finally {
      globalThis.IntersectionObserver = origIO
    }
  })
})

// ============================================================================
// 4. useUnsavedChanges
// ============================================================================

describe('useUnsavedChanges', () => {
  it('wires beforeunload, integrates directly with useForm().isDirty, supports confirmLeave and allowNextNavigation', () => {
    const win = createMockWindow(false)
    const form = useForm({
      initialValues: { title: '' },
      onSubmit: () => {},
    })

    const guard = useUnsavedChanges(form.isDirty, {
      window: win,
      message: 'Discard draft?',
    })

    // Clean form is not blocked
    expect(guard.isBlocked.value).toBe(false)
    expect(guard.confirmLeave()).toBe(true)
    expect(win.dispatchBeforeUnload().defaultPrevented).toBe(false)

    // Editing form makes it dirty -> blocks unload & navigation
    form.setValue('title', 'Draft post')
    expect(form.isDirty.value).toBe(true)
    expect(guard.isBlocked.value).toBe(true)

    const unload = win.dispatchBeforeUnload()
    expect(unload.defaultPrevented).toBe(true)
    expect(unload.returnValue).toBe('Discard draft?')

    // confirmLeave delegates to confirm() -> false when user cancels
    expect(guard.confirmLeave()).toBe(false)
    expect(win.confirmCalls).toEqual(['Discard draft?'])

    // allowNextNavigation bypasses the next check once, then re-arms
    guard.allowNextNavigation()
    expect(guard.isBlocked.value).toBe(false)
    expect(guard.confirmLeave()).toBe(true)
    expect(guard.isBlocked.value).toBe(true)
    expect(guard.confirmLeave('Really leave?')).toBe(false)
    expect(win.confirmCalls).toEqual(['Discard draft?', 'Really leave?'])

    // cleanup detaches listener
    guard.cleanup()
    expect(win.listenerCount()).toBe(0)
    expect(guard.confirmLeave()).toBe(true)
  })

  it('accepts getter functions, reactive form objects, and is safe in SSR without window', () => {
    let dirty = false
    const getterGuard = useUnsavedChanges(() => dirty, { confirm: () => false })
    expect(getterGuard.isBlocked.value).toBe(false)
    dirty = true
    expect(getterGuard.isBlocked.value).toBe(true)
    expect(getterGuard.confirmLeave()).toBe(false)
    getterGuard.cleanup()

    const form = useForm({ initialValues: { name: '' }, onSubmit: () => {} })
    const formGuard = useUnsavedChanges(form, { confirm: () => true })
    form.setValue('name', 'Chris')
    expect(formGuard.isBlocked.value).toBe(true)
    expect(formGuard.confirmLeave()).toBe(true)
    formGuard.cleanup()
  })
})

// ============================================================================
// 5. useOptimistic
// ============================================================================

describe('useOptimistic', () => {
  it('applies optimistic update immediately, commits on success, and rolls back on error', async () => {
    const items = ref<string[]>(['A'])
    const opt = useOptimistic(items, (list, item: string) => [...list, item])

    expect(opt.state.value).toEqual(['A'])
    expect(opt.isPending.value).toBe(false)

    // Successful mutation commits
    let resolveMutation!: () => void
    const promise = opt.mutate('B', () => new Promise<void>((r) => { resolveMutation = r }))

    expect(opt.state.value).toEqual(['A', 'B'])
    expect(opt.isPending.value).toBe(true)
    expect(opt.pendingCount.value).toBe(1)
    expect(items.value).toEqual(['A']) // authoritative source not yet mutated

    resolveMutation()
    await promise

    expect(opt.isPending.value).toBe(false)
    expect(opt.state.value).toEqual(['A', 'B'])
    expect(items.value).toEqual(['A', 'B'])

    // Failing mutation automatically rolls back
    let rejectMutation!: (err: Error) => void
    const failPromise = opt.mutate('C', () => new Promise<void>((_, rej) => { rejectMutation = rej }))

    expect(opt.state.value).toEqual(['A', 'B', 'C'])
    expect(opt.isPending.value).toBe(true)

    rejectMutation(new Error('server rejected'))
    await expect(failPromise).rejects.toThrow('server rejected')

    expect(opt.isPending.value).toBe(false)
    expect(opt.error.value?.message).toBe('server rejected')
    expect(opt.state.value).toEqual(['A', 'B'])
    expect(items.value).toEqual(['A', 'B'])
  })

  it('handles concurrent overlapping mutations with independent rollback and commit', async () => {
    const items = ref<string[]>(['A'])
    const opt = useOptimistic(items, (list, item: string) => [...list, item])

    let rejectFirst!: (err: Error) => void
    let resolveSecond!: () => void

    const p1 = opt.mutate('B', () => new Promise<void>((_, rej) => { rejectFirst = rej }))
    const p2 = opt.mutate('C', () => new Promise<void>((res) => { resolveSecond = res }))

    expect(opt.pendingCount.value).toBe(2)
    expect(opt.state.value).toEqual(['A', 'B', 'C'])

    // First fails -> rolls back ONLY 'B', keeping pending 'C'!
    rejectFirst(new Error('B failed'))
    await expect(p1).rejects.toThrow('B failed')

    expect(opt.pendingCount.value).toBe(1)
    expect(opt.state.value).toEqual(['A', 'C'])
    expect(items.value).toEqual(['A'])

    // Second succeeds -> commits 'C' cleanly
    resolveSecond()
    await p2

    expect(opt.pendingCount.value).toBe(0)
    expect(opt.isPending.value).toBe(false)
    expect(opt.state.value).toEqual(['A', 'C'])
    expect(items.value).toEqual(['A', 'C'])
  })

  it('supports manual addOptimistic(), custom commit(), and rollbackAll()', async () => {
    const counter = ref(10)
    const opt = useOptimistic(counter, (n, delta: number) => n + delta)

    const h1 = opt.addOptimistic(5)
    const h2 = opt.addOptimistic(3)
    expect(opt.state.value).toBe(18)

    h1.rollback()
    expect(opt.state.value).toBe(13)

    h2.commit()
    expect(opt.state.value).toBe(13)
    expect(counter.value).toBe(13)

    // Custom commit merges server response
    await opt.mutate(1, async () => ({ serverTotal: 100 }), {
      commit: (_base, result) => result.serverTotal,
    })
    expect(opt.state.value).toBe(100)
    expect(counter.value).toBe(100)

    // rollbackAll discards everything pending
    opt.addOptimistic(7)
    opt.addOptimistic(8)
    expect(opt.state.value).toBe(115)
    opt.rollbackAll()
    expect(opt.state.value).toBe(100)
    expect(opt.pendingCount.value).toBe(0)
  })
})

it('manual triggers and visibility resumes share an active poll', async () => {
  const doc = createMockDocument()
  const pending = Promise.withResolvers<void>()
  const callback = mock(() => pending.promise)
  const poll = usePoll(callback, 60_000, { document: doc })
  doc.setVisibility('hidden')
  doc.setVisibility('visible')
  const refresh = poll.trigger()
  pending.resolve()
  await refresh
  poll.stop()
  expect(callback).toHaveBeenCalledTimes(1)
})

it('a stopped poll ignores a late callback rejection', async () => {
  const pending = Promise.withResolvers<void>()
  const onError = mock(() => {})
  const poll = usePoll(() => pending.promise, 60_000, { immediate: false, onError })
  const refresh = poll.trigger()
  poll.stop()
  pending.reject(new Error('too late'))
  await refresh
  expect(onError).not.toHaveBeenCalled()
  expect(poll.errorCount.value).toBe(0)
})

it('a callback can pause the polling loop synchronously during resume', async () => {
  let reads = 0
  const poll = usePoll(() => {
    reads++
    poll.pause()
  }, 10, { immediate: false })
  poll.resume()
  await sleep(35)
  poll.stop()
  expect(reads).toBe(1)
})
