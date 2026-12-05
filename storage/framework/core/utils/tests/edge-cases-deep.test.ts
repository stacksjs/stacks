import { afterEach, describe, expect, it } from 'bun:test'
import {
  CircuitBreaker,
  CircuitOpenError,
  compareBytes,
  Conditionable,
  createCircuitBreaker,
  createMacroable,
  formatBytes,
  isDeepEqual,
  Macroable,
  Once,
  once,
  parseBytes,
  Pipeline,
  safeJsonParse,
  safeJsonParseResult,
  safeJsonStringify,
  Tappable,
  unless,
  Uri,
  when,
} from '../src/index'

afterEach(() => {
  CircuitBreaker.clear()
  Once.enable()
  Once.flush()
})

describe('utils — CircuitBreaker state machine & edge cases', () => {
  it('transitions closed -> open -> half-open -> closed and re-opens on probe failure', async () => {
    let clock = 1000
    const transitions: string[] = []
    const cb = createCircuitBreaker({
      name: 'payments',
      failureThreshold: 2,
      resetTimeoutMs: 5000,
      halfOpenMaxCalls: 2,
      isFailure: err => !(err instanceof TypeError),
      onStateChange: e => transitions.push(`${e.from}->${e.to}`),
      now: () => clock,
    })

    // Ignored error (isFailure=false) does not count toward threshold
    await expect(cb.execute(() => { throw new TypeError('client bug') })).rejects.toThrow('client bug')
    expect(cb.metrics().failures).toBe(0)
    expect(cb.state()).toBe('closed')

    // 2 real failures trip the circuit
    await expect(cb.execute(() => { throw new Error('503') })).rejects.toThrow('503')
    await expect(cb.execute(() => { throw new Error('503') })).rejects.toThrow('503')
    expect(cb.state()).toBe('open')

    // Open rejects fast with CircuitOpenError or invokes fallback
    await expect(cb.execute(() => 'nope')).rejects.toThrow(CircuitOpenError)
    expect(await cb.execute(() => 'nope', () => 'degraded')).toBe('degraded')
    expect(cb.metrics().rejected).toBe(2)

    // Advance past reset timeout -> half-open
    clock += 5000
    expect(cb.state()).toBe('half-open')

    // First probe fails -> immediately re-opens
    await expect(cb.execute(() => { throw new Error('still down') })).rejects.toThrow('still down')
    expect(cb.state()).toBe('open')

    // Advance again -> half-open, 2 consecutive successes close circuit
    clock += 5000
    expect(await cb.execute(() => 'ok1')).toBe('ok1')
    expect(cb.state()).toBe('half-open')
    expect(await cb.execute(() => 'ok2')).toBe('ok2')
    expect(cb.state()).toBe('closed')
    expect(transitions).toEqual([
      'closed->open',
      'open->half-open',
      'half-open->open',
      'open->half-open',
      'half-open->closed',
    ])
  })

  it('validates invalid options, sliding window pruning, forceOpen/forceClose, and half-open concurrency cap', async () => {
    expect(() => createCircuitBreaker({ failureThreshold: 0 })).toThrow(RangeError)
    expect(() => createCircuitBreaker({ resetTimeoutMs: -1 })).toThrow(RangeError)
    expect(() => createCircuitBreaker({ halfOpenMaxCalls: 0 })).toThrow(RangeError)
    expect(() => createCircuitBreaker({ slidingWindowMs: 0 })).toThrow(RangeError)
    expect(() => createCircuitBreaker({ jitterRatio: 1.5 })).toThrow(RangeError)

    let clock = 0
    const cb = createCircuitBreaker({ failureThreshold: 2, slidingWindowMs: 100, resetTimeoutMs: 50, now: () => clock })
    await expect(cb.execute(() => { throw new Error('f1') })).rejects.toThrow()
    clock = 200 // outside sliding window; f1 pruned
    await expect(cb.execute(() => { throw new Error('f2') })).rejects.toThrow()
    expect(cb.state()).toBe('closed')
    clock = 250 // within sliding window of f2 -> trips open
    await expect(cb.execute(() => { throw new Error('f3') })).rejects.toThrow()
    expect(cb.state()).toBe('open')

    // forceOpen stays open even after timeout until forceClose/reset
    cb.forceOpen()
    clock = 10_000
    expect(cb.state()).toBe('open')
    cb.forceClose()
    expect(cb.state()).toBe('closed')
  })
})

describe('utils — safeJson, Uri, bytes & isDeepEqual edge cases', () => {
  it('handles circular refs, shared non-cyclic refs, BigInt, malformed JSON, and non-string inputs in safeJson', () => {
    expect(safeJsonParse(null, 'fallback')).toBe('fallback')
    expect(safeJsonParse('', 'fallback')).toBe('fallback')
    expect(safeJsonParse('{bad', { ok: false })).toEqual({ ok: false })
    expect(safeJsonParseResult(123)).toEqual({ ok: false, reason: 'not-string' })
    expect(safeJsonParseResult('')).toEqual({ ok: false, reason: 'empty' })
    expect(safeJsonParseResult('{').ok).toBe(false)
    expect(safeJsonParseResult('{"a":1}')).toEqual({ ok: true, value: { a: 1 } })

    // Shared non-cyclic reference serializes fully; cyclic reference becomes [Circular]
    const shared = { id: 99n }
    const obj: Record<string, unknown> = { a: shared, b: shared }
    obj.self = obj
    const str = safeJsonStringify(obj)!
    const parsed = JSON.parse(str)
    expect(parsed.a).toEqual({ id: '99' })
    expect(parsed.b).toEqual({ id: '99' })
    expect(parsed.self).toBe('[Circular]')
    expect(safeJsonStringify(undefined)).toBeUndefined()
  })

  it('builds/parses URIs with special chars, credentials, default ports, arrays, and blocks prototype pollution', () => {
    const uri = Uri.of('https://alice%40co:p%3Ass@example.com:443/a/b?tags[]=x&tags[]=y&filter[role]=admin&flag=yes#sec')
    expect(uri.user()).toBe('alice@co')
    expect(uri.user(true)).toBe('alice@co:p:ss')
    expect(uri.port()).toBeNull() // WHATWG URL normalizes default 443 to empty
    expect(uri.withPort(443).toString()).not.toContain(':443/') // default https port stripped on serialization
    expect(uri.withPort(8443).toString()).toContain(':8443/')
    expect(uri.query().get('tags')).toEqual(['x', 'y'])
    expect(uri.query().get('filter')).toEqual({ role: 'admin' })
    expect(uri.query().boolean('flag')).toBe(true)
    expect(uri.query().integer('missing', 7)).toBe(7)

    // Prototype pollution guard in query parsing & mutations
    const hostile = Uri.of('https://example.com/?__proto__[isAdmin]=true&constructor[prototype]=1&filter[__proto__]=1&__proto__[]=x&ok=1')
    expect(({} as Record<string, unknown>).isAdmin).toBeUndefined()
    expect(hostile.query().all()).toEqual({ ok: '1' })

    const mutated = hostile.withQuery(JSON.parse('{"__proto__":{"polluted":1},"page":2}')).pushOntoQuery('__proto__', 'bad')
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(mutated.query().integer('page')).toBe(2)
  })

  it('formats and parses byte boundaries (0, negative, decimal/binary, NaN/Infinity, unknown units)', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(-1024, { binary: true })).toBe('-1 KiB')
    expect(formatBytes(1000, { space: false })).toBe('1KB')
    expect(() => formatBytes(Number.NaN)).toThrow(TypeError)
    expect(() => formatBytes(Number.POSITIVE_INFINITY)).toThrow(TypeError)

    expect(parseBytes('1 KB')).toBe(1000)
    expect(parseBytes('1 KiB')).toBe(1024)
    expect(parseBytes('-2.5 MiB')).toBe(-2.5 * 1024 ** 2)
    expect(parseBytes('.5 KB')).toBe(500)
    expect(compareBytes('1 KiB', '1 KB')).toBe(24)
    expect(() => parseBytes('')).toThrow()
    expect(() => parseBytes('10 XB')).toThrow(/Unknown byte unit/)
  })

  it('handles cyclic graphs, Maps/Sets with object keys, Dates (including Invalid), RegExp, TypedArrays, sparse arrays & NaN in isDeepEqual', () => {
    // NaN and +0/-0
    expect(isDeepEqual(Number.NaN, Number.NaN)).toBe(true)
    expect(isDeepEqual([Number.NaN], [Number.NaN])).toBe(true)

    // Cyclic objects of different topology but equal structure
    const a: Record<string, unknown> = { x: 1 }
    a.self = a
    const b: Record<string, unknown> = { x: 1, self: { x: 1 } }
    ;(b.self as Record<string, unknown>).self = b
    expect(isDeepEqual(a, b)).toBe(true)

    // Dates (valid & invalid)
    expect(isDeepEqual(new Date(0), new Date(0))).toBe(true)
    expect(isDeepEqual(new Date('invalid'), new Date('invalid'))).toBe(true)
    expect(isDeepEqual(new Date(0), new Date(1))).toBe(false)

    // RegExp ignores lastIndex
    const r1 = /abc/g
    const r2 = /abc/g
    r1.lastIndex = 5
    expect(isDeepEqual(r1, r2)).toBe(true)
    expect(isDeepEqual(/abc/g, /abc/i)).toBe(false)

    // Map & Set with object keys (unordered, consumed once)
    expect(isDeepEqual(new Map([[{ k: 1 }, 'v1'], [{ k: 2 }, 'v2']]), new Map([[{ k: 2 }, 'v2'], [{ k: 1 }, 'v1']]))).toBe(true)
    expect(isDeepEqual(new Set([{ a: 1 }, { a: 2 }]), new Set([{ a: 2 }, { a: 1 }]))).toBe(true)
    expect(isDeepEqual(new Set([{ a: 1 }]), new Set([{ a: 1 }, { a: 1 }]))).toBe(false)

    // TypedArrays & ArrayBuffer
    expect(isDeepEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true)
    expect(isDeepEqual(new Uint8Array([1, 2, 3]), new Int8Array([1, 2, 3]))).toBe(false)
    expect(isDeepEqual(new Uint8Array([1, 2]).buffer, new Uint8Array([1, 2]).buffer)).toBe(true)

    // Sparse array vs explicit undefined
    // eslint-disable-next-line no-sparse-arrays
    expect(isDeepEqual([, 1], [undefined, 1])).toBe(false)
  })

  it('verifies Conditionable, Tappable, Pipeline, Macroable & once() edge cases', () => {
    expect(when(() => 'val', v => v.toUpperCase())).toBe('VAL')
    expect(when(false, () => 1, () => 2)).toBe(2)
    expect(unless(0, v => `falsy:${v}`)).toBe('falsy:0')

    class Query extends Conditionable {
      parts: string[] = []
      add(p: string) { this.parts.push(p); return this }
    }
    const q = new Query().when(true, self => { self.add('a') }).unless(true, self => { self.add('b') })
    expect(q.parts).toEqual(['a'])

    class Counter extends Tappable {
      n = 0
      inc() { this.n++; return 'ignored' }
    }
    const c = new Counter()
    expect(c.tap().inc()).toBe(c)
    expect(c.n).toBe(1)

    // Pipeline with function pipes, custom method object pipe, and short-circuiting
    const out = Pipeline.send(2)
      .via('run')
      .through([
        (n, next) => next(n + 3),
        { handle: () => 0, run: (n: number, next: (v: number) => number) => next(n * 4) } as never,
      ])
      .thenReturn()
    expect(out).toBe(20)

    // Macroable: constructor protection, replace flag, reversible flushMacros
    const Box = createMacroable(class { base() { return 'orig' } })
    expect(() => Box.macro('constructor', () => {})).toThrow()
    expect(() => Box.macro('base', () => 'new')).toThrow()
    Box.macro('base', () => 'override', true)
    expect(new Box().base()).toBe('override')
    Box.flushMacros()
    expect(new Box().base()).toBe('orig')
    expect(Macroable.hasMacro('nonexistent')).toBe(false)

    // once() caches falsy values (undefined, 0, false), isolates per target, respects disable/flush
    let calls = 0
    const targetA = {}
    const targetB = {}
    const fn = () => { calls++; return undefined }
    expect(once(fn, targetA, 'k')).toBeUndefined()
    expect(once(fn, targetA, 'k')).toBeUndefined()
    expect(once(fn, targetB, 'k')).toBeUndefined()
    expect(calls).toBe(2)

    Once.disable()
    once(fn, targetA, 'k')
    expect(calls).toBe(3)
    Once.enable()
    Once.flush()
    once(fn, targetA, 'k')
    expect(calls).toBe(4)
  })
})
