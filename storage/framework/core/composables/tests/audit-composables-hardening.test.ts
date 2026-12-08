import { describe, expect, it } from 'bun:test'
import { createQueryClient, useQuery } from '../src/useQuery'
import { useEventListener } from '../src/useEventListener'
import { ref } from '@stacksjs/stx'

describe('Composables hardening: useQuery GC & key serialization + useEventListener watch cleanup', () => {
  it('garbage-collects entries that were unmounted while a fetch was still in flight', async () => {
    const client = createQueryClient({ gcTime: 10 })
    let resolveFetch!: (val: string) => void
    const pending = new Promise<string>((r) => { resolveFetch = r })

    const q = useQuery({
      key: ['in-flight-unmount'],
      queryFn: () => pending,
      client,
    })

    // Unsubscribe BEFORE the fetch resolves
    q.unsubscribe()

    // Now resolve the fetch — .finally() must schedule GC because subscribers.size === 0
    resolveFetch('loaded')
    await pending
    await Bun.sleep(40)

    expect(client.get(['in-flight-unmount'])).toBeUndefined()
  })

  it('does not collide query keys containing distinct Dates, RegExps, undefined vs null, or BigInts', () => {
    const client = createQueryClient({ gcTime: Infinity })
    client.set(['dates', new Date('2026-01-01T00:00:00Z')], 'jan')
    client.set(['dates', new Date('2026-02-01T00:00:00Z')], 'feb')
    expect(client.get(['dates', new Date('2026-01-01T00:00:00Z')])).toBe('jan')
    expect(client.get(['dates', new Date('2026-02-01T00:00:00Z')])).toBe('feb')

    client.set(['undef', undefined], 'u')
    client.set(['undef', null], 'n')
    expect(client.get(['undef', undefined])).toBe('u')
    expect(client.get(['undef', null])).toBe('n')

    client.set(['re', /foo/i], 'i')
    client.set(['re', /foo/g], 'g')
    expect(client.get(['re', /foo/i])).toBe('i')
    expect(client.get(['re', /foo/g])).toBe('g')

    client.set(['big', 1n], 'one')
    client.set(['big', 2n], 'two')
    expect(client.get(['big', 1n])).toBe('one')
    expect(client.get(['big', 2n])).toBe('two')
  })

  it('stops watching reactive target refs after stop() is called in useEventListener', () => {
    let adds = 0
    let removes = 0
    const makeTarget = () => ({
      addEventListener: () => { adds++ },
      removeEventListener: () => { removes++ },
    }) as unknown as HTMLElement

    const elRef = ref<HTMLElement | null>(makeTarget())
    const stop = useEventListener(elRef, 'click', () => {})
    expect(adds).toBe(1)

    stop()
    expect(removes).toBe(1)

    // Mutating the ref after stop() must NOT re-register on the new target
    elRef.value = makeTarget()
    expect(adds).toBe(1)
  })
})
