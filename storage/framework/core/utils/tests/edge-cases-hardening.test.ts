import { afterEach, describe, expect, it } from 'bun:test'
import {
  Concurrency,
  debounce,
  defer,
  Lottery,
  merge,
  mergeDefaults,
  Num,
  retry,
  throttle,
  Uri,
  withoutDefer,
} from '../src/index'
import { calculateDelay } from '../src/retry'

afterEach(() => {
  Lottery.determineResultNormally()
  Num.useLocale('en')
})

describe('utils hardening — Uri malformed percent-encoding, IPv6, cycles & immutability', () => {
  it('handles malformed percent-encoding in query strings without throwing URIError and survives cyclic query objects', () => {
    const uri = Uri.of('https://example.com/search?q=100%&bad=%ZZ&ok=hello+world')
    expect(uri.query().get('q')).toBe('100%')
    expect(uri.query().get('bad')).toBe('%ZZ')
    expect(uri.query().get('ok')).toBe('hello world')
    expect(uri.decode()).toContain('100%')

    // IPv6 host + custom port + relative URI handling
    const ipv6 = Uri.of('http://[::1]:8080/api/v1?a=1#frag')
    expect(ipv6.host()).toBe('[::1]')
    expect(ipv6.port()).toBe(8080)
    expect(ipv6.pathSegments()).toEqual(['api', 'v1'])
    expect(ipv6.fragment()).toBe('frag')

    const relative = Uri.of('/items/42?sort=asc#top')
    expect(relative.scheme()).toBeNull()
    expect(relative.host()).toBeNull()
    expect(relative.path()).toBe('/items/42')
    expect(relative.toString()).toBe('/items/42?sort=asc#top')

    // Cyclic object in withQuery must not stack-overflow
    const cyclic: Record<string, unknown> = { a: '1' }
    cyclic.self = cyclic
    const withCyclic = Uri.of('https://example.com').withQuery({ filter: cyclic })
    expect(withCyclic.query().get('filter')).toEqual({ a: '1', self: {} })
  })
})

describe('utils hardening — Num formatting, spell, ordinal, pairs bounds & locale restoration', () => {
  it('guards NaN/Infinity in Num.pairs and Num.ordinal, and restores locale on sync/async throw', async () => {
    expect(() => Num.pairs(10, 0)).toThrow(RangeError)
    expect(() => Num.pairs(10, Number.NaN)).toThrow(RangeError)
    expect(() => Num.pairs(Number.POSITIVE_INFINITY, 5)).toThrow(RangeError)
    expect(() => Num.pairs(10, 5, Number.NEGATIVE_INFINITY)).toThrow(RangeError)
    expect(Num.pairs(25, 10)).toEqual([[0, 9], [10, 19], [20, 25]])

    expect(Num.ordinal(Number.NaN)).toBe('NaN')
    expect(Num.ordinal(Number.POSITIVE_INFINITY)).toBe('Infinity')
    expect(Num.ordinal(1)).toBe('1st')
    expect(Num.ordinal(1, 'de')).toBe('1st')
    // A value that rounds to zero carries no minus sign.
    expect(Num.format(-0.0001, 2)).toBe('0.00')
    expect(Num.percentage(-0.001)).toBe('0%')
    expect(Num.currency(-0.004)).toBe('$0.00')
    expect(Num.format(-1.5, 1)).toBe('-1.5')
    expect(Num.ordinal(22, 'fr')).toBe('22nd')
    expect(Num.ordinal(11)).toBe('11th')
    expect(Num.ordinal(22)).toBe('22nd')
    expect(Num.ordinal(33)).toBe('33rd')
    expect(Num.ordinal(-1)).toBe('-1st')

    expect(Num.spell(0)).toBe('zero')
    expect(Num.spell(-42.5)).toBe('minus forty-two point five')
    expect(Num.spell(Number.NaN)).toBe('NaN')
    expect(Num.spellOrdinal(21)).toBe('twenty-first')
    expect(Num.spellOrdinal(12)).toBe('twelfth')
    expect(Num.abbreviate(1_500_000, 1)).toBe('1.5M')
    expect(Num.fileSize(0)).toBe('0 B')
    expect(Num.fileSize(-2048)).toBe('-2 KB')
    expect(Num.clamp(5, 1, 3)).toBe(3)
    expect(Num.trim(12.3000)).toBe(12.3)

    // Locale restored even when callback throws synchronously or rejects asynchronously
    expect(() => Num.withLocale('de-DE', () => {
      expect(Num.defaultLocale()).toBe('de-DE')
      throw new Error('sync boom')
    })).toThrow('sync boom')
    expect(Num.defaultLocale()).toBe('en')

    await expect(Num.withLocale('fr-FR', async () => {
      expect(Num.defaultLocale()).toBe('fr-FR')
      throw new Error('async boom')
    })).rejects.toThrow('async boom')
    expect(Num.defaultLocale()).toBe('en')
  })
})

describe('utils hardening — Lottery, Concurrency, debounce/throttle, retry, merge & defer', () => {
  it('validates Lottery probability bounds, choose(Infinity) guard, and deterministic sequence controls', () => {
    expect(() => Lottery.odds(-0.1)).toThrow(RangeError)
    expect(() => Lottery.odds(1.5)).toThrow(RangeError)
    expect(() => Lottery.odds(1, 0)).toThrow(RangeError)
    expect(() => Lottery.odds(Number.NaN, 10)).toThrow(RangeError)
    expect(() => Lottery.odds(0.5).choose(Number.POSITIVE_INFINITY)).toThrow(RangeError)
    expect(() => Lottery.odds(0.5).choose(Number.NaN)).toThrow(RangeError)

    Lottery.fix([true, false, true])
    const picks = Lottery.odds(1, 100).winner(() => 'W').loser(() => 'L').choose(3)
    expect(picks).toEqual(['W', 'L', 'W'])

    Lottery.alwaysLose(() => {
      expect(Lottery.odds(1).choose()).toBe(false)
    })
    Lottery.alwaysWin(() => {
      expect(Lottery.odds(0).choose()).toBe(true)
    })
  })

  it('bounds Concurrency parallelism, preserves order, guards __proto__ keys, and validates concurrency limits', async () => {
    expect(Concurrency.run([() => 1], { concurrency: 0 })).rejects.toThrow(RangeError)
    expect(Concurrency.map([1, 2], x => x, { concurrency: Number.NaN })).rejects.toThrow(RangeError)

    let active = 0
    let maxActive = 0
    const mapped = await Concurrency.map([10, 20, 30, 40, 50], async (n) => {
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise(resolve => setTimeout(resolve, 2))
      active--
      return n * 2
    }, { concurrency: 2 })
    expect(mapped).toEqual([20, 40, 60, 80, 100])
    expect(maxActive).toBeLessThanOrEqual(2)

    // Own __proto__ key in record tasks must not mutate output prototype
    const tasks = Object.create(null) as Record<string, () => unknown>
    tasks.__proto__ = () => ({ polluted: true })
    tasks.safe = () => 'ok'
    const recordRes = await Concurrency.run(tasks)
    expect(Object.getPrototypeOf(recordRes)).toBe(Object.prototype)
    expect(Object.hasOwn(recordRes, '__proto__')).toBe(true)
    expect(recordRes.safe).toBe('ok')
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    // defer inside withoutDefer executes registered tasks inline
    const ran: string[] = []
    await withoutDefer(async () => {
      defer(() => { ran.push('a') })
      Concurrency.defer(() => { ran.push('b') })
    })
    expect(ran).toEqual(['a', 'b'])
  })

  it('verifies debounce flush/cancel, throttle leading/cancel, retry backoff, and cyclic merge safety', async () => {
    const calls: string[] = []
    const debounced = debounce((v: string) => { calls.push(v); return v.toUpperCase() }, 50)
    debounced('first')
    debounced('second')
    expect(calls).toEqual([])
    expect(debounced.flush()).toBe('SECOND')
    expect(calls).toEqual(['second'])
    debounced('third')
    debounced.cancel()
    await new Promise(resolve => setTimeout(resolve, 70))
    expect(calls).toEqual(['second'])

    const tCalls: number[] = []
    const throttled = throttle((n: number) => { tCalls.push(n); return n }, 40)
    expect(throttled(1)).toBe(1)
    throttled(2)
    throttled.cancel()
    await new Promise(resolve => setTimeout(resolve, 55))
    expect(tCalls).toEqual([1])

    let attempts = 0
    const retried = await retry(async () => {
      attempts++
      if (attempts < 3) throw new Error('transient')
      return 'recovered'
    }, { retries: 3, initialDelay: 1, jitter: false })
    expect(retried).toBe('recovered')
    expect(attempts).toBe(3)
    expect(calculateDelay(0, 10, 2, false)).toBe(10)
    expect(calculateDelay(2, 10, 2, false)).toBe(40)
    expect(() => calculateDelay(-1, 10, 2, false)).toThrow(RangeError)

    // merge & mergeDefaults ignore __proto__ and survive cycles
    const cyclic: Record<string, unknown> = { a: [1] }
    cyclic.self = cyclic
    const merged = merge({ a: [0], keep: true } as Record<string, unknown>, cyclic, JSON.parse('{"__proto__":{"bad":true}}'))
    expect(merged.a).toEqual([0, 1])
    expect(({} as Record<string, unknown>).bad).toBeUndefined()
    expect(mergeDefaults({ a: 1 } as Record<string, unknown>, { a: 2, b: 3 })).toEqual({ a: 1, b: 3 })
  })
})
