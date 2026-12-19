import { describe, expect, mock, test } from 'bun:test'
import { createQueryClient, queryClient, useMutation, useQuery } from '../src/useQuery'

/**
 * Tests for useQuery / useMutation / queryClient (stacksjs/stacks#1939
 * Phase A). Covers: cache, dedup, stale-while-revalidate, prefix
 * invalidation, optimistic + rollback via the documented pattern.
 */

function tick(ms = 0): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

describe('queryClient - cache + invalidate', () => {
  test('get/set round-trips', () => {
    const c = createQueryClient()
    c.set(['users'], [{ id: 1 }])
    expect(c.get(['users'])).toEqual([{ id: 1 }])
  })

  test('set with updater fn sees the previous value', () => {
    const c = createQueryClient()
    c.set(['count'], 1)
    c.set<number>(['count'], old => (old ?? 0) + 1)
    expect(c.get(['count'])).toBe(2)
  })

  test('stable key hashing - object key order does not matter', () => {
    const c = createQueryClient()
    c.set(['judges', { practiceArea: 'tax', state: 'CA' }], ['A'])
    expect(c.get(['judges', { state: 'CA', practiceArea: 'tax' }])).toEqual(['A'])
  })

  test('invalidate matches by prefix', async () => {
    const c = createQueryClient()
    c.set(['judges'], ['root'])
    c.set(['judges', { state: 'CA' }], ['ca'])
    c.set(['judges', { state: 'NY' }], ['ny'])
    c.set(['other'], ['no-match'])

    let calls = 0
    const subs: Array<() => void> = []
    for (const key of [['judges'], ['judges', { state: 'CA' }], ['judges', { state: 'NY' }], ['other']]) {
      const e = c._entry(key)
      subs.push(c._subscribe(e.hash, () => { calls++ }))
    }

    await c.invalidate(['judges'])
    expect(calls).toBe(3)
    subs.forEach(off => off())
  })

  test('clear empties the cache', () => {
    const c = createQueryClient()
    c.set(['a'], 1)
    c.set(['b'], 2)
    c.clear()
    expect(c.get(['a'])).toBeUndefined()
    expect(c.get(['b'])).toBeUndefined()
  })
})

describe('useQuery - fetch + cache + dedup', () => {
  test('first fetch populates data + clears isLoading', async () => {
    const c = createQueryClient()
    const q = useQuery({
      queryKey: ['x'],
      queryFn: async () => ({ x: 1 }),
      client: c,
    })
    expect(q.isLoading.value).toBe(true)
    await tick(5)
    expect(q.data.value).toEqual({ x: 1 })
    expect(q.isLoading.value).toBe(false)
    expect(q.isFetching.value).toBe(false)
    expect(q.error.value).toBeNull()
  })

  test('error surfaces on error ref', async () => {
    const c = createQueryClient()
    const q = useQuery({
      queryKey: ['fail'],
      queryFn: async () => { throw new Error('boom') },
      client: c,
    })
    await tick(5)
    expect(q.error.value?.message).toBe('boom')
    expect(q.data.value).toBeUndefined()
    expect(q.isFetching.value).toBe(false)
  })

  test('staleTime serves cached data without refetch', async () => {
    const c = createQueryClient()
    const fn = mock(async () => ({ n: Date.now() }))
    const q1 = useQuery({ queryKey: ['s'], queryFn: fn, staleTime: 60_000, client: c })
    await tick(5)
    expect(fn).toHaveBeenCalledTimes(1)
    const first = q1.data.value

    const q2 = useQuery({ queryKey: ['s'], queryFn: fn, staleTime: 60_000, client: c })
    await tick(5)
    expect(fn).toHaveBeenCalledTimes(1) // dedup — same fresh cache
    expect(q2.data.value).toEqual(first)
  })

  test('refetch bypasses staleTime', async () => {
    const c = createQueryClient()
    let n = 0
    const q = useQuery({
      queryKey: ['r'],
      queryFn: async () => ++n,
      staleTime: 60_000,
      client: c,
    })
    await tick(5)
    expect(q.data.value).toBe(1)
    await q.refetch()
    expect(q.data.value).toBe(2)
  })

  test('concurrent fetches dedup into one in-flight promise', async () => {
    const c = createQueryClient()
    let inflightCalls = 0
    const fn = mock(async () => {
      inflightCalls++
      await tick(20)
      return { ok: true }
    })

    const q1 = useQuery({ queryKey: ['d'], queryFn: fn, client: c })
    const q2 = useQuery({ queryKey: ['d'], queryFn: fn, client: c })
    await tick(40)
    expect(inflightCalls).toBe(1)
    expect(q1.data.value).toEqual({ ok: true })
    expect(q2.data.value).toEqual({ ok: true })
  })

  test('invalidate triggers active queries to refetch', async () => {
    const c = createQueryClient()
    let n = 0
    const q = useQuery({
      queryKey: ['inv', { tag: 'a' }],
      queryFn: async () => ++n,
      client: c,
    })
    await tick(5)
    expect(q.data.value).toBe(1)

    await c.invalidate(['inv'])
    await tick(5)
    expect(q.data.value).toBe(2)
  })

  test('enabled=false skips initial fetch; refetch still works', async () => {
    const c = createQueryClient()
    const fn = mock(async () => 'lazy')
    const q = useQuery({ queryKey: ['lazy'], queryFn: fn, enabled: false, client: c })
    await tick(5)
    expect(fn).toHaveBeenCalledTimes(0)
    expect(q.data.value).toBeUndefined()
    expect(q.isLoading.value).toBe(false)

    await q.refetch()
    expect(q.data.value).toBe('lazy')
  })

  test('signal passes through to queryFn so callers can abort', async () => {
    const c = createQueryClient()
    let sawSignal: AbortSignal | undefined
    useQuery({
      queryKey: ['sig'],
      queryFn: async ({ signal }) => {
        sawSignal = signal
        return 1
      },
      client: c,
    })
    await tick(5)
    expect(sawSignal).toBeInstanceOf(AbortSignal)
  })
})

describe('useMutation - write + optimistic + rollback', () => {
  test('mutateAsync resolves with data', async () => {
    const m = useMutation({
      mutationFn: async (id: number) => ({ id, done: true }),
    })
    const result = await m.mutateAsync(7)
    expect(result).toEqual({ id: 7, done: true })
    expect(m.data.value).toEqual({ id: 7, done: true })
    expect(m.isPending.value).toBe(false)
  })

  test('fire-and-forget mutate sets data + clears pending', async () => {
    const m = useMutation({
      mutationFn: async (s: string) => `hi ${s}`,
    })
    m.mutate('there')
    expect(m.isPending.value).toBe(true)
    await tick(5)
    expect(m.data.value).toBe('hi there')
    expect(m.isPending.value).toBe(false)
  })

  test('error surfaces on error ref + invokes onError', async () => {
    let caughtCtx: unknown
    const m = useMutation({
      mutationFn: async () => { throw new Error('fail') },
      onMutate: () => ({ snapshot: 'before' }),
      onError: (_err, _vars, ctx) => { caughtCtx = ctx },
    })
    m.mutate(undefined as unknown as void)
    await tick(5)
    expect(m.error.value?.message).toBe('fail')
    expect(caughtCtx).toEqual({ snapshot: 'before' })
  })

  test('optimistic + rollback via queryClient (the canonical pattern)', async () => {
    const c = createQueryClient()
    c.set<{ id: number, followed: boolean }[]>(['judges'], [
      { id: 1, followed: false },
      { id: 2, followed: false },
    ])

    const followJudge = useMutation<unknown, number, { prev: unknown }>({
      mutationFn: async () => { throw new Error('server says no') },
      onMutate: (judgeId) => {
        const prev = c.get(['judges'])
        c.set<{ id: number, followed: boolean }[]>(['judges'], old =>
          (old ?? []).map(j => j.id === judgeId ? { ...j, followed: true } : j))
        return { prev }
      },
      onError: (_err, _vars, ctx) => {
        if (ctx?.prev !== undefined) c.set(['judges'], ctx.prev as unknown[])
      },
    })

    followJudge.mutate(1)
    await tick(5)

    // Optimistic update was rolled back
    expect(c.get(['judges'])).toEqual([
      { id: 1, followed: false },
      { id: 2, followed: false },
    ])
    expect(followJudge.error.value?.message).toBe('server says no')
  })

  test('onSettled fires on both success and error', async () => {
    let settled = 0
    const ok = useMutation({
      mutationFn: async () => 'ok',
      onSettled: () => { settled++ },
    })
    await ok.mutateAsync(undefined as unknown as void)

    const bad = useMutation({
      mutationFn: async () => { throw new Error('x') },
      onSettled: () => { settled++ },
    })
    bad.mutate(undefined as unknown as void)
    await tick(5)

    expect(settled).toBe(2)
  })

  test('reset() clears data + error + pending', async () => {
    const m = useMutation({ mutationFn: async () => 'v' })
    await m.mutateAsync(undefined as unknown as void)
    expect(m.data.value).toBe('v')
    m.reset()
    expect(m.data.value).toBeUndefined()
    expect(m.error.value).toBeNull()
    expect(m.isPending.value).toBe(false)
  })
})

describe('Phase B - predicate invalidation', () => {
  test('invalidate({ predicate }) refetches only matching keys', async () => {
    const c = createQueryClient()
    let aN = 0
    let bN = 0
    const qa = useQuery({ queryKey: ['judges', 1], queryFn: async () => ++aN, client: c })
    const qb = useQuery({ queryKey: ['cases', 1], queryFn: async () => ++bN, client: c })
    await tick(5)
    expect(qa.data.value).toBe(1)
    expect(qb.data.value).toBe(1)

    await c.invalidate({ predicate: key => key[0] === 'judges' })
    await tick(5)
    expect(qa.data.value).toBe(2) // matched → refetched
    expect(qb.data.value).toBe(1) // not matched → untouched
  })

  test('predicate can match on a tag anywhere in the key', async () => {
    const c = createQueryClient()
    let n = 0
    const q = useQuery({ queryKey: ['list', { entity: 'judge' }], queryFn: async () => ++n, client: c })
    await tick(5)
    await c.invalidate({ predicate: key => JSON.stringify(key).includes('judge') })
    await tick(5)
    expect(q.data.value).toBe(2)
  })
})

describe('Phase B - garbage collection', () => {
  test('gc() removes entries with no subscribers and no inflight', async () => {
    const c = createQueryClient()
    const q = useQuery({ queryKey: ['gc1'], queryFn: async () => 1, client: c })
    await tick(5)
    expect(c.get(['gc1'])).toBe(1)
    expect(c.gc()).toBe(0) // still subscribed — not collectable
    q.unsubscribe()
    expect(c.gc()).toBe(1) // now collectable
    expect(c.get(['gc1'])).toBeUndefined()
  })

  test('gcTime:0 auto-collects on last unsubscribe', async () => {
    const c = createQueryClient({ gcTime: 0 })
    const q = useQuery({ queryKey: ['gc2'], queryFn: async () => 1, client: c })
    await tick(5)
    q.unsubscribe()
    await tick(5)
    expect(c.get(['gc2'])).toBeUndefined()
  })

  test('re-subscribing before GC cancels the collection', async () => {
    const c = createQueryClient({ gcTime: 20 })
    const q1 = useQuery({ queryKey: ['gc3'], queryFn: async () => 1, client: c })
    await tick(5)
    q1.unsubscribe() // schedules GC in 20ms
    const q2 = useQuery({ queryKey: ['gc3'], queryFn: async () => 2, staleTime: 60_000, client: c }) // re-subscribes, cancels GC
    await tick(40) // past the original gcTime
    expect(c.get(['gc3'])).toBe(1) // survived (cached, fresh) — GC was cancelled
    q2.unsubscribe()
  })

  test('an entry with an in-flight fetch is not collected', async () => {
    const c = createQueryClient()
    const q = useQuery({
      queryKey: ['gc4'],
      queryFn: async () => { await tick(30); return 1 },
      client: c,
    })
    q.unsubscribe() // unsubscribe while the fetch is still in flight
    expect(c.gc()).toBe(0) // inflight → not collectable
    await tick(40)
    expect(c.gc()).toBe(1) // settled + no subscribers → collectable
  })
})

describe('Phase B - refetch on focus / reconnect', () => {
  test('refetchOnFocus refetches (when stale) on a focus event', async () => {
    const c = createQueryClient()
    const target = new EventTarget()
    let n = 0
    const q = useQuery({
      queryKey: ['focus'],
      queryFn: async () => ++n,
      refetchOnFocus: true,
      window: target,
      client: c,
    })
    await tick(5)
    expect(q.data.value).toBe(1)
    target.dispatchEvent(new Event('focus'))
    await tick(5)
    expect(q.data.value).toBe(2) // stale (staleTime 0) → refetched
  })

  test('refetchOnFocus does NOT refetch while data is still fresh', async () => {
    const c = createQueryClient()
    const target = new EventTarget()
    let n = 0
    const q = useQuery({
      queryKey: ['focus-fresh'],
      queryFn: async () => ++n,
      staleTime: 60_000,
      refetchOnFocus: true,
      window: target,
      client: c,
    })
    await tick(5)
    target.dispatchEvent(new Event('focus'))
    await tick(5)
    expect(q.data.value).toBe(1) // fresh → focus is a no-op
  })

  test('refetchOnReconnect refetches on an online event', async () => {
    const c = createQueryClient()
    const target = new EventTarget()
    let n = 0
    const q = useQuery({
      queryKey: ['reconnect'],
      queryFn: async () => ++n,
      refetchOnReconnect: true,
      window: target,
      client: c,
    })
    await tick(5)
    target.dispatchEvent(new Event('online'))
    await tick(5)
    expect(q.data.value).toBe(2)
  })

  test('unsubscribe removes the focus/online listeners', async () => {
    const c = createQueryClient()
    const target = new EventTarget()
    let n = 0
    const q = useQuery({
      queryKey: ['focus-cleanup'],
      queryFn: async () => ++n,
      refetchOnFocus: true,
      window: target,
      client: c,
    })
    await tick(5)
    q.unsubscribe()
    target.dispatchEvent(new Event('focus'))
    await tick(5)
    expect(n).toBe(1) // listener was removed — no extra fetch
  })
})

describe('default queryClient is usable but isolated per test via clear()', () => {
  test('exported queryClient holds + clears state', () => {
    queryClient.clear()
    queryClient.set(['ping'], 1)
    expect(queryClient.get(['ping'])).toBe(1)
    queryClient.clear()
    expect(queryClient.get(['ping'])).toBeUndefined()
  })
})

test('an older fetch cannot overwrite an explicit cache write', async () => {
  const client = createQueryClient()
  const stale = Promise.withResolvers<string>()
  const query = useQuery({ client, queryKey: ['name'], queryFn: () => stale.promise })
  const pending = query.refetch()
  client.set(['name'], 'saved')
  stale.resolve('old')
  await pending
  expect(client.get(['name'])).toBe('saved')
  expect(query.data.value).toBe('saved')
  query.unsubscribe()
})

test('a failing settlement hook cannot roll back a successful mutation or run twice', async () => {
  const onSettled = mock(() => { throw new Error('refresh failed') })
  const onError = mock(() => {})
  const mutation = useMutation({ mutationFn: async () => 'saved', onSettled, onError })
  await expect(mutation.mutateAsync()).rejects.toThrow('refresh failed')
  expect(onSettled).toHaveBeenCalledTimes(1)
  expect(onError).not.toHaveBeenCalled()
  expect(mutation.data.value).toBe('saved')
  expect(mutation.isPending.value).toBe(false)
})

test('mutation results follow submission order even when earlier requests finish last', async () => {
  const older = Promise.withResolvers<string>()
  const mutation = useMutation({ mutationFn: (name: string) => name === 'old' ? older.promise : Promise.resolve(name) })
  const pending = mutation.mutateAsync('old')
  await mutation.mutateAsync('new')
  expect(mutation.isPending.value).toBe(true)
  older.resolve('old')
  expect(await pending).toBe('old')
  expect(mutation.data.value).toBe('new')
  expect(mutation.isPending.value).toBe(false)
})

test('reset retires pending mutations without affecting later calls', async () => {
  const old = Promise.withResolvers<string>()
  const fresh = Promise.withResolvers<string>()
  const mutation = useMutation({ mutationFn: (n: number) => n === 1 ? old.promise : fresh.promise })
  const first = mutation.mutateAsync(1)
  mutation.reset()
  const second = mutation.mutateAsync(2)
  old.reject(new Error('old'))
  await expect(first).rejects.toThrow('old')
  expect(mutation.error.value).toBeNull()
  expect(mutation.isPending.value).toBe(true)
  fresh.resolve('fresh')
  await second
  expect(mutation.isPending.value).toBe(false)
})

test('synchronous fetcher failures follow the same cleanup path as rejections', async () => {
  const client = createQueryClient()
  const queryKey = ['throw']
  const queryFn = (): Promise<number> => { throw new Error('offline') }
  const query = useQuery({ client, queryKey, queryFn, enabled: false })
  await query.refetch()
  expect(query.error.value?.message).toBe('offline')
  expect(query.isFetching.value).toBe(false)
  await client.prefetchQuery(queryKey, queryFn)
  expect(query.isFetching.value).toBe(false)
  query.unsubscribe()
})

test('explicit invalidation overrides infinite freshness when no subscriber is mounted', async () => {
  const client = createQueryClient()
  const queryKey = ['list']
  client.set(queryKey, 'old')
  await client.invalidate(queryKey)
  await client.prefetchQuery(queryKey, async () => 'updated', { staleTime: Infinity })
  expect(client.get(queryKey)).toBe('updated')
  await client.invalidate(queryKey)
  const query = useQuery({ client, queryKey, staleTime: Infinity, queryFn: async () => 'latest' })
  await tick()
  expect(query.data.value).toBe('latest')
  query.unsubscribe()
})

test('subscribers track fetching throughout shared queries and prefetches', async () => {
  const client = createQueryClient()
  const queryKey = ['shared']
  const queryFn = async () => 1
  const first = useQuery({ client, queryKey, queryFn })
  const second = useQuery({ client, queryKey, queryFn })
  expect(second.isFetching.value).toBe(true)
  await second.refetch()
  const refresh = first.refetch()
  expect(second.isFetching.value).toBe(true)
  expect(second.isLoading.value).toBe(false)
  await refresh
  const warming = client.prefetchQuery(queryKey, queryFn)
  expect(first.isFetching.value).toBe(true)
  await warming
  expect(second.isFetching.value).toBe(false)
  first.unsubscribe()
  second.unsubscribe()
})

test('cancelling an invalidated query does not immediately restart it', async () => {
  const client = createQueryClient()
  const queryKey = ['refresh']
  client.set(queryKey, 'existing')
  const queryFn = mock(async () => 'new')
  const query = useQuery({ client, queryKey, queryFn, staleTime: Infinity })
  const invalidation = client.invalidate(queryKey)
  await client.cancelQueries(queryKey)
  await invalidation
  expect(queryFn).toHaveBeenCalledTimes(1)
  expect(query.data.value).toBe('existing')
  expect(query.isFetching.value).toBe(false)
  query.unsubscribe()
})

test('unsubscribed consumers ignore late data while the shared cache still warms', async () => {
  const client = createQueryClient()
  const queryKey = ['late']
  const query = useQuery({ client, queryKey, queryFn: async () => 'loaded' })
  const pending = query.refetch()
  query.unsubscribe()
  await pending
  expect(query.data.value).toBeUndefined()
  expect(client.get(queryKey)).toBe('loaded')
})

for (const mode of ['query', 'prefetch']) {
  test(`a synchronous cache write inside a ${mode} cannot block subsequent refetches`, async () => {
    const client = createQueryClient()
    const queryKey = ['seed']
    const queryFn = async () => {
      if (client.get(queryKey) === undefined) {
        client.set(queryKey, 'seed')
        return 'obsolete'
      }
      return 'fresh'
    }
    const query = useQuery({ client, queryKey, queryFn, enabled: false })
    if (mode === 'query')
      await query.refetch()
    else
      await client.prefetchQuery(queryKey, queryFn)
    expect(query.data.value).toBe('seed')
    await query.refetch()
    expect(query.data.value).toBe('fresh')
    query.unsubscribe()
  })
}
