import { afterEach, describe, expect, it } from 'bun:test'
import { claimIdempotencyKey, createStacksRouter, type IdempotencyEntry, type IdempotencyEntryStore, provideMiddleware, resetRouterIdempotencyStore } from '../src'

function memoryStore(atomic = true): IdempotencyEntryStore<string> & { entries: Map<string, IdempotencyEntry<string>> } {
  const entries = new Map<string, IdempotencyEntry<string>>()
  const read = (key: string) => {
    const entry = entries.get(key)
    return entry && entry.expiresAt > Date.now() ? entry : null
  }
  return {
    entries,
    get: read,
    set: (key, entry) => { entries.set(key, entry) },
    delete: (key) => { entries.delete(key) },
    ...(atomic
      ? { setIfAbsent: (key: string, entry: IdempotencyEntry<string>) => {
          if (read(key))
            return false
          entries.set(key, entry)
          return true
        } }
      : {}),
  }
}

async function claimed(store: IdempotencyEntryStore<string>, leaseSeconds = 1) {
  const result = await claimIdempotencyKey(store, 'k', 'fp', { ttlSeconds: 60, leaseSeconds })
  if (!('claim' in result))
    throw new Error('the key was already held')
  return result.claim
}

describe('idempotency claims', () => {
  it('stay held past the lease while the work runs', async () => {
    const store = memoryStore()
    const claim = await claimed(store)
    await Bun.sleep(1300)

    expect(await claimIdempotencyKey(store, 'k', 'fp', { ttlSeconds: 60 })).toMatchObject({ held: true, entry: { state: 'pending' } })
    await claim.complete('done')
    expect(store.entries.get('k')).toMatchObject({ state: 'completed', response: 'done' })
  })

  it('cannot overwrite or release what a later request took', async () => {
    const store = memoryStore()
    const lapsed = await claimed(store)
    store.entries.delete('k')
    const later = await claimed(store)

    await lapsed.release()
    expect(store.entries.get('k')?.owner).toBe(later.owner)
    await later.complete('later')
    await lapsed.complete('stale')
    expect(store.entries.get('k')?.response).toBe('later')
  })

  it('let one of several simultaneous requests through, with or without an atomic store', async () => {
    for (const atomic of [true, false]) {
      const store = memoryStore(atomic)
      const results = await Promise.all(Array.from({ length: 8 }, () => claimIdempotencyKey(store, 'k', 'fp', { ttlSeconds: 60 })))
      const winners = results.filter(result => 'claim' in result)
      expect(winners).toHaveLength(1)
      await (winners[0] as { claim: { release: () => Promise<void> } }).claim.release()
      expect(await claimIdempotencyKey(store, 'k', 'fp', { ttlSeconds: 60 })).toHaveProperty('claim')
    }
  })
})

describe('a route that times out while its handler still runs', () => {
  afterEach(resetRouterIdempotencyStore)

  const post = () => new Request('http://localhost/charge', { method: 'POST', headers: { 'Idempotency-Key': 'charge-1' } })

  function setup(handler: () => Promise<unknown>) {
    provideMiddleware({
      'test.idempotent.timeout': async () => ({
        default: {
          handle: (req: any) => {
            req._idempotencyContext = { key: 'charge-1', storageKey: 'POST:/charge:charge-1', fingerprint: 'fp', ttlSeconds: 60 }
          },
        },
      }),
    })
    const router = createStacksRouter({ csrf: false })
    router.post('/charge', handler).middleware('test.idempotent.timeout' as any).timeout(30)
    return router
  }

  it('refuses a retry until the work ends, then replays its result', async () => {
    let calls = 0
    const work = Promise.withResolvers<void>()
    const router = setup(async () => {
      calls++
      await work.promise
      return { charged: calls }
    })

    expect((await router.handleRequest(post())).status).toBe(504)
    expect((await router.handleRequest(post())).status).toBe(409)

    work.resolve()
    await Bun.sleep(20)
    const replayed = await router.handleRequest(post())
    expect(replayed.headers.get('Idempotency-Replayed')).toBe('true')
    expect(await replayed.json()).toEqual({ charged: 1 })
    expect(calls).toBe(1)
  })

  it('frees the key when that work fails', async () => {
    let calls = 0
    const router = setup(async () => {
      if (++calls > 1)
        return { charged: calls }
      await Bun.sleep(60)
      throw new Error('declined')
    })

    expect((await router.handleRequest(post())).status).toBe(504)
    await Bun.sleep(80)
    expect(await (await router.handleRequest(post())).json()).toEqual({ charged: 2 })
  })
})
