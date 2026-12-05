import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import {
  CircuitBreaker,
  CircuitOpenError,
  Concurrency,
  Context,
  createCircuitBreaker,
  Lottery,
  Num,
  Once,
  once,
  Process,
  ProcessTimedOutError,
  Sleep,
  Uri,
} from '../src/index'

afterEach(() => {
  Once.enable()
  Once.flush()
  Context.flush()
  Context.clearCallbacks()
  CircuitBreaker.clear()
  Num.useLocale('en')
  Sleep.restore()
  Lottery.determineResultNormally()
  Process.restore()
})

describe('Round 7 — once() closure isolation & WeakMap GC safety', () => {
  it('never collides distinct closures capturing different tenant/user state', () => {
    const loadSecret = (userId: string) => once(() => `secret-for-${userId}`)

    expect(loadSecret('alice')).toBe('secret-for-alice')
    expect(loadSecret('bob')).toBe('secret-for-bob')
    expect(loadSecret('charlie')).toBe('secret-for-charlie')

    // Identical function reference still memoizes (including falsy values)
    let runs = 0
    const shared = () => {
      runs++
      return 0
    }
    expect(once(shared)).toBe(0)
    expect(once(shared)).toBe(0)
    expect(runs).toBe(1)

    // Explicit global key deduplicates across distinct closures intentionally
    let keyedRuns = 0
    expect(once(() => ++keyedRuns, undefined, 'global-key')).toBe(1)
    expect(once(() => ++keyedRuns, undefined, 'global-key')).toBe(1)
    expect(keyedRuns).toBe(1)

    Once.flush()
    expect(once(shared)).toBe(0)
    expect(runs).toBe(2)
  })
})

describe('Round 7 — Uri protocol-relative, scheme-only & delimiter validation', () => {
  it('parses protocol-relative URIs into host, port, and path', () => {
    const protoRel = Uri.of('//evil.com/path?x=1#top')
    expect(protoRel.scheme()).toBeNull()
    expect(protoRel.host()).toBe('evil.com')
    expect(protoRel.port()).toBeNull()
    expect(protoRel.path()).toBe('/path')
    expect(protoRel.query().string('x')).toBe('1')
    expect(protoRel.fragment()).toBe('top')
    expect(protoRel.toString()).toBe('//evil.com/path?x=1#top')

    const withPort80 = Uri.of('//evil.com:80/login')
    expect(withPort80.host()).toBe('evil.com')
    expect(withPort80.port()).toBe(80)
    expect(withPort80.toString()).toBe('//evil.com:80/login')

    const ipv6Rel = Uri.of('//[::1]:8080/api')
    expect(ipv6Rel.host()).toBe('[::1]')
    expect(ipv6Rel.port()).toBe(8080)
    expect(ipv6Rel.path()).toBe('/api')
  })

  it('parses RFC 3986 scheme-only URIs into scheme and preserves non-authority serialization', () => {
    const js = Uri.of('javascript:alert(1)')
    expect(js.scheme()).toBe('javascript')
    expect(js.host()).toBeNull()
    expect(js.path()).toBe('alert(1)')
    expect(js.toString()).toBe('javascript:alert(1)')

    const data = Uri.of('data:text/html;base64,PGgxPmhpPC9oMT4=')
    expect(data.scheme()).toBe('data')
    expect(data.host()).toBeNull()
    expect(data.path()).toBe('text/html;base64,PGgxPmhpPC9oMT4=')
    expect(data.toString()).toBe('data:text/html;base64,PGgxPmhpPC9oMT4=')

    const mailto = Uri.of('mailto:a@b.com?subject=hello#frag')
    expect(mailto.scheme()).toBe('mailto')
    expect(mailto.host()).toBeNull()
    expect(mailto.path()).toBe('a@b.com')
    expect(mailto.query().string('subject')).toBe('hello')
    expect(mailto.fragment()).toBe('frag')
    expect(mailto.toString()).toBe('mailto:a@b.com?subject=hello#frag')
  })

  it('rejects delimiter and CRLF injection in withScheme, withHost, withPath, and withFragment', () => {
    const base = Uri.of('https://example.com/safe')

    for (const badScheme of ['http://evil.com', 'http?a=1', 'http#f', 'http/x', 'http\r\n', '123http']) {
      expect(() => base.withScheme(badScheme)).toThrow(TypeError)
    }
    for (const badHost of ['evil.com/path', 'evil.com?q=1', 'evil.com#frag', 'user@evil.com', 'evil.com\r\nX-Inject: 1', 'evil.com:8080']) {
      expect(() => base.withHost(badHost)).toThrow(TypeError)
    }
    expect(base.withHost('[::1]').host()).toBe('[::1]')

    for (const badPath of ['/a?injected=1', '/a#frag', '/a\r\nInjected: 1', '/a\0b']) {
      expect(() => base.withPath(badPath)).toThrow(TypeError)
    }
    // Relative URI cannot be turned into protocol-relative authority via withPath
    expect(() => Uri.of('/safe').withPath('//evil.com/steal')).toThrow(TypeError)
    expect(() => base.withFragment('ok\r\nHeader: 1')).toThrow(TypeError)
  })
})

describe('Round 7 — Process timeout grandchild cleanup, unhandled rejection guard & prod memory leak', () => {
  it('terminates grandchild process trees on timeout without hanging stdout/stderr streams', async () => {
    const start = performance.now()
    // Spawn a subshell with a background grandchild holding stdout open AND ignoring SIGTERM
    await expect(
      Process.timeout(0.2).run('sh -c "trap \'\' TERM; sleep 30 & sleep 30"'),
    ).rejects.toBeInstanceOf(ProcessTimedOutError)
    const elapsed = performance.now() - start
    expect(elapsed).toBeLessThan(3000)
  }, 5000)

  it('does not emit unhandled rejections when .start() times out before .wait() is awaited', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const invoked = Process.timeout(0.1).start('sleep 5')
      // Intentionally delay awaiting wait() until well past timeout
      await Bun.sleep(450)
      expect(unhandled).toHaveLength(0)
      await expect(invoked.wait()).rejects.toBeInstanceOf(ProcessTimedOutError)
    }
    finally {
      process.off('unhandledRejection', onUnhandled)
    }
  }, 5000)

  it('does not retain executed processes in recordedProcesses when faking is disabled', async () => {
    Process.restore()
    const res = await Process.env({ SECRET_API_TOKEN: 'super-secret' }).run('printf "ok"')
    expect(res.output()).toBe('ok')
    // recordedProcesses must remain empty in non-fake (production) mode
    Process.assertNothingRan()
  })
})

describe('Round 7 — Context prototype safety & deep cloning', () => {
  it('backs stores with null prototype, rejects unsafe keys, and deep-clones nested plain objects', () => {
    for (const unsafeKey of ['__proto__', 'constructor', 'prototype']) {
      expect(() => Context.add(unsafeKey, 'bad')).toThrow(TypeError)
      expect(() => Context.addIf(unsafeKey, 'bad')).toThrow(TypeError)
      expect(() => Context.addHidden(unsafeKey, 'bad')).toThrow(TypeError)
      expect(() => Context.addHiddenIf(unsafeKey, 'bad')).toThrow(TypeError)
      expect(() => Context.push(unsafeKey, 'bad')).toThrow(TypeError)
      expect(() => Context.pushHidden(unsafeKey, 'bad')).toThrow(TypeError)
    }

    const recordWithProto = JSON.parse('{"__proto__":{"polluted":true},"ok":1}') as Record<string, unknown>
    expect(() => Context.add(recordWithProto)).toThrow(TypeError)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    // hydrate() strips unsafe keys without polluting Object.prototype
    Context.hydrate({
      data: JSON.parse('{"__proto__":{"polluted":true},"user":{"name":"Ada","roles":["admin"]}}'),
      hidden: JSON.parse('{"constructor":"bad","token":{"raw":"xyz"}}'),
    })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Context.has('__proto__')).toBe(false)
    expect(Context.hasHidden('constructor')).toBe(false)

    // Deep-clone isolation: mutating Context.all() or dehydrate() snapshot never mutates live store
    const allCopy = Context.all() as { user: { name: string, roles: string[] } }
    allCopy.user.name = 'Mutated'
    allCopy.user.roles.push('hacker')
    expect(Context.get('user')).toEqual({ name: 'Ada', roles: ['admin'] })

    const unsub = Context.dehydrating((ctx) => {
      const user = ctx.get<{ name: string }>('user')
      user.name = 'SnapshotOnly'
    })
    try {
      const snap = Context.dehydrate()
      expect((snap.data.user as { name: string }).name).toBe('SnapshotOnly')
      expect((Context.get<{ name: string }>('user')).name).toBe('Ada')
    }
    finally {
      unsub()
    }
  })
})

describe('Round 7 — CircuitBreaker half-open cap, generation counter & slidingWindow consecutiveFailures', () => {
  it('caps half-open probes by halfOpenInFlight + halfOpenSuccesses >= halfOpenMaxCalls', async () => {
    let clock = 1000
    const breaker = createCircuitBreaker({
      name: 'half-open-cap',
      failureThreshold: 1,
      resetTimeoutMs: 1000,
      halfOpenMaxCalls: 2,
      now: () => clock,
    })

    await expect(breaker.execute(() => Promise.reject(new Error('down')))).rejects.toThrow('down')
    clock += 1000
    expect(breaker.state()).toBe('half-open')

    // 1st probe completes (halfOpenSuccesses = 1, remaining quota = 1)
    expect(await breaker.execute(() => 'ok-1')).toBe('ok-1')
    expect(breaker.state()).toBe('half-open')

    // Start 2nd probe (inFlight = 1, successes = 1 => 1 + 1 >= 2)
    let resolveSecond!: (v: string) => void
    const secondPromise = breaker.execute(() => new Promise<string>((r) => { resolveSecond = r }))

    // A 3rd concurrent probe must be rejected immediately because 1 + 1 >= 2
    await expect(breaker.execute(() => 'excess-probe')).rejects.toBeInstanceOf(CircuitOpenError)

    resolveSecond('ok-2')
    expect(await secondPromise).toBe('ok-2')
    expect(breaker.state()).toBe('closed')
  })

  it('prevents pre-reset slow failures from re-tripping a freshly reset circuit via generation counter', async () => {
    const breaker = createCircuitBreaker({
      name: 'gen-guard',
      failureThreshold: 1,
      resetTimeoutMs: 5000,
    })

    let rejectSlow!: (err: Error) => void
    const slowCall = breaker.execute(() => new Promise<string>((_, reject) => {
      rejectSlow = reject
    }))

    // Reset circuit while slowCall is still in-flight
    breaker.reset()

    // Slow pre-reset call now fails
    rejectSlow(new Error('stale failure'))
    await expect(slowCall).rejects.toThrow('stale failure')

    // Circuit MUST remain closed and clean (not re-tripped by stale failure)
    expect(breaker.state()).toBe('closed')
    expect(breaker.metrics().failures).toBe(0)
    expect(breaker.metrics().consecutiveFailures).toBe(0)
  })

  it('resets consecutiveFailures to 0 on success even when slidingWindowMs is configured', async () => {
    let clock = 1000
    const breaker = createCircuitBreaker({
      name: 'sliding-reset',
      failureThreshold: 5,
      slidingWindowMs: 10_000,
      now: () => clock,
    })

    await expect(breaker.execute(() => Promise.reject(new Error('f1')))).rejects.toThrow()
    await expect(breaker.execute(() => Promise.reject(new Error('f2')))).rejects.toThrow()
    expect(breaker.metrics().consecutiveFailures).toBe(2)

    expect(await breaker.execute(() => 'ok')).toBe('ok')
    expect(breaker.metrics().consecutiveFailures).toBe(0)
  })
})

describe('Round 7 — Num, Sleep, Concurrency & Lottery hardening', () => {
  it('isolates concurrent async Num.withLocale() scopes and guards Num.pairs()', async () => {
    const [de, en] = await Promise.all([
      Num.withLocale('de-DE', async () => {
        await Bun.sleep(15)
        return Num.format(1234.56, 2)
      }),
      Num.withLocale('en-US', async () => {
        await Bun.sleep(5)
        return Num.format(1234.56, 2)
      }),
    ])
    expect(de).toBe('1.234,56')
    expect(en).toBe('1,234.56')
    expect(Num.defaultLocale()).toBe('en')

    // Non-finite offset rejected
    expect(() => Num.pairs(10, 2, 0, Number.NaN)).toThrow(RangeError)
    expect(() => Num.pairs(10, 2, 0, Number.POSITIVE_INFINITY)).toThrow(RangeError)

    // Huge start where lower + by === lower breaks instead of infinite looping
    const pairs = Num.pairs(1e18 + 1000, 1, 1e18)
    expect(pairs.length).toBe(1)
  })

  it('rejects non-finite Sleep amounts and chunks sleeps above 2_147_483_647 ms', async () => {
    expect(() => Sleep.for(Number.NaN)).toThrow(RangeError)
    expect(() => Sleep.for(Number.POSITIVE_INFINITY)).toThrow(RangeError)
    expect(() => Sleep.usleep(Number.NaN)).toThrow(RangeError)
    expect(() => Sleep.sleep(Number.POSITIVE_INFINITY)).toThrow(RangeError)
    expect(() => Sleep.for(1).second().and(Number.NaN)).toThrow(RangeError)

    const delays: number[] = []
    const spy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      delays.push(ms ?? 0)
      fn()
      return 0 as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout)
    try {
      await Sleep.for(2_147_483_647 + 5000).milliseconds()
      expect(delays).toEqual([2_147_483_647, 5000])
    }
    finally {
      spy.mockRestore()
    }
  })

  it('aborts bounded Concurrency worker loops on first error without pulling remaining tasks', async () => {
    const startedRun: number[] = []
    await expect(Concurrency.run([
      async () => {
        startedRun.push(0)
        await Bun.sleep(5)
        throw new Error('fail-0')
      },
      async () => {
        startedRun.push(1)
        await Bun.sleep(20)
        return 1
      },
      async () => {
        startedRun.push(2)
        return 2
      },
      async () => {
        startedRun.push(3)
        return 3
      },
    ], { concurrency: 2 })).rejects.toThrow('fail-0')
    expect(startedRun).toEqual([0, 1])

    const startedMap: number[] = []
    await expect(Concurrency.map([0, 1, 2, 3], async (item) => {
      startedMap.push(item)
      if (item === 0) {
        await Bun.sleep(5)
        throw new Error('map-fail-0')
      }
      await Bun.sleep(20)
      return item
    }, { concurrency: 2 })).rejects.toThrow('map-fail-0')
    expect(startedMap).toEqual([0, 1])
  })

  it('keeps Lottery.alwaysWin/alwaysLose active across async callbacks and restores in finally', async () => {
    const winResult = await Lottery.alwaysWin(async () => {
      await Bun.sleep(10)
      return Lottery.odds(0).choose()
    })
    expect(winResult).toBe(true)
    // Restored to normal after promise settled
    expect(Lottery.odds(0).choose()).toBe(false)

    const loseResult = await Lottery.alwaysLose(async () => {
      await Bun.sleep(10)
      return Lottery.odds(1).choose()
    })
    expect(loseResult).toBe(false)
    expect(Lottery.odds(1).choose()).toBe(true)

    // Restores even on async rejection
    await expect(Lottery.alwaysWin(async () => {
      await Bun.sleep(5)
      throw new Error('async lottery err')
    })).rejects.toThrow('async lottery err')
    expect(Lottery.odds(0).choose()).toBe(false)
  })
})
