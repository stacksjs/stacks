import { describe, expect, it } from 'bun:test'
import { MemoryIdempotencyStore, withIdempotencyKey } from '../src/idempotency'

describe('concurrent order submissions', () => {
  it('shares the local receipt while a durable claim is held, without replaying cookies', async () => {
    const store = new MemoryIdempotencyStore()
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    let calls = 0
    const submit = (qty = 1) => withIdempotencyKey({
      scope: 'POST:/orders',
      idempotencyKey: 'same-order',
      payload: { qty },
      store,
      execute: async () => {
        calls++
        started.resolve()
        await finish.promise
        return new Response('receipt', { status: 201, headers: { 'Set-Cookie': 'example=1' } })
      },
    })
    const first = submit()
    await started.promise
    const retry = submit()
    expect((await submit(2)).status).toBe(409)
    finish.resolve()
    expect((await first).status).toBe(201)
    const receipt = await retry
    expect(receipt.status).toBe(201)
    expect(await receipt.text()).toBe('receipt')
    expect(receipt.headers.get('X-Idempotent-Replayed')).toBe('true')
    expect(receipt.headers.has('Set-Cookie')).toBe(false)
    expect(calls).toBe(1)
  })

  it('releases all local waiters when another worker wins the claim or the store fails', async () => {
    const claim = Promise.withResolvers<boolean>()
    const store = {
      get: () => null,
      set: () => { throw new Error('unexpected write') },
      claim: () => claim.promise,
    }
    const submit = () => withIdempotencyKey({
      scope: 'POST:/orders',
      idempotencyKey: 'remote-order',
      payload: { qty: 1 },
      store,
      execute: async () => { throw new Error('unexpected execution') },
    })
    const responses = Promise.all([submit(), submit()])
    claim.resolve(false)
    for (const result of await responses) {
      expect(result.status).toBe(409)
      expect(result.headers.get('Retry-After')).toBe('2')
      expect(await result.json()).toMatchObject({ error: 'idempotency_in_progress' })
    }

    let attempts = 0
    store.claim = async () => {
      attempts++
      throw new Error('store unavailable')
    }
    const results = await Promise.allSettled([submit(), submit()])
    expect(attempts).toBe(1)
    for (const result of results)
      expect(result).toMatchObject({ status: 'rejected', reason: new Error('store unavailable') })
    await expect(submit()).rejects.toThrow('store unavailable')
    expect(attempts).toBe(2)
  })
})
