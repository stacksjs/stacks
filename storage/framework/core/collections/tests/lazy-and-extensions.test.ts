import { describe, expect, test } from 'bun:test'
import {
  chunkWhile,
  collect,
  dot,
  ensure,
  ItemNotFoundError,
  LazyCollection,
  MultipleItemsFoundError,
  multiply,
  pipeInto,
  pipeThrough,
  select,
  sliding,
  splitIn,
  undot,
  value,
} from '../src'

describe('LazyCollection (sync & async streaming)', () => {
  describe('constructors', () => {
    test('LazyCollection.range supports ascending, descending, and custom step', () => {
      expect(LazyCollection.range(1, 5).toArray()).toEqual([1, 2, 3, 4, 5])
      expect(LazyCollection.range(5, 1).toArray()).toEqual([5, 4, 3, 2, 1])
      expect(LazyCollection.range(0, 10, 3).toArray()).toEqual([0, 3, 6, 9])
      expect(LazyCollection.range(10, 0, -4).toArray()).toEqual([10, 6, 2])
      expect(() => LazyCollection.range(1, 5, 0)).toThrow(RangeError)
      expect(() => LazyCollection.range(1, 5, -1)).toThrow(RangeError)
    })

    test('LazyCollection.times generates values lazily', () => {
      let called = 0
      const lazy = LazyCollection.times(1_000_000, (i) => {
        called++
        return i * 10
      })
      expect(called).toBe(0)
      expect(lazy.take(3).toArray()).toEqual([0, 10, 20])
      expect(called).toBe(3)
      expect(LazyCollection.times(4).toArray()).toEqual([0, 1, 2, 3])
      expect(LazyCollection.times(0).toArray()).toEqual([])
    })

    test('LazyCollection.empty yields nothing', () => {
      const empty = LazyCollection.empty<number>()
      expect(empty.toArray()).toEqual([])
      expect(empty.count()).toBe(0)
      expect(empty.first()).toBeUndefined()
      expect(empty.last()).toBeUndefined()
    })

    test('LazyCollection.make and LazyCollection.from accept generators and iterables', () => {
      const fromSet = LazyCollection.from(new Set([10, 20, 30]))
      expect(fromSet.all()).toEqual([10, 20, 30])
      expect(fromSet.eager()).toEqual([10, 20, 30])

      const fromFn = LazyCollection.make(function* () {
        yield 'a'
        yield 'b'
      })
      expect([...fromFn]).toEqual(['a', 'b'])
      // Re-iterable because source is a generator factory
      expect([...fromFn]).toEqual(['a', 'b'])
    })
  })

  describe('true lazy streaming & short-circuiting (no intermediate arrays)', () => {
    test('first, take and break close the upstream generators of streaming transforms', () => {
      const closed: string[] = []
      function* values(name: string) {
        try {
          yield 1
          yield 2
        }
        finally {
          closed.push(name)
        }
      }

      expect(LazyCollection.make(values('map')).map(n => n + 1).first()).toBe(2)
      expect(closed).toEqual(['map'])
      expect(LazyCollection.make(values('filter')).filter(Boolean).take(1).all()).toEqual([1])
      expect(closed).toEqual(['map', 'filter'])
      const nested = LazyCollection.make(values('outer')).reject(n => n < 0).flatMap(() => values('inner'))
      for (const item of nested) {
        expect(item).toBe(1)
        break
      }
      expect(closed).toEqual(['map', 'filter', 'inner', 'outer'])
    })

    test('a promise handoff keeps the source open only until the consumer stops', async () => {
      const events: string[] = []
      const source = LazyCollection.make(function* () {
        try {
          for (const n of [1, 2, 3]) {
            events.push(`pull ${n}`)
            yield n
          }
        }
        finally {
          events.push('close')
        }
      })

      const selected = source.filter(n => Promise.resolve(n === 2)).map(n => n * 2)
      expect(await selected.first()).toBe(4)
      expect(events).toEqual(['pull 1', 'pull 2', 'close'])

      events.length = 0
      expect(await source.flatMap(n => Promise.resolve([n, -n])).take(1).all()).toEqual([1])
      expect(events).toEqual(['pull 1', 'close'])

      events.length = 0
      expect(() => [...source.map(n => Promise.resolve(n)).take(1)]).toThrow(TypeError)
      expect(events).toEqual(['pull 1', 'close'])
    })

    test('callback failures close the source before propagating the error', async () => {
      let closed = 0
      const source = LazyCollection.make(function* () {
        try {
          yield 1
          yield 2
        }
        finally {
          closed++
        }
      })

      const error = new Error('callback failed')
      expect(() => source.filter(() => { throw error }).all()).toThrow(error)
      expect(closed).toBe(1)
      await expect(source.reject(() => Promise.reject(error)).all()).rejects.toThrow(error)
      expect(closed).toBe(2)
      await expect(source.map(n => Promise.resolve(n)).map(() => { throw error }).all()).rejects.toThrow(error)
      expect(closed).toBe(3)

      const remembered = source.map(n => n * 2).remember()
      expect(remembered.filter(Boolean).first()).toBe(2)
      expect(closed).toBe(3)
      expect(remembered.all()).toEqual([2, 4])
      expect(closed).toBe(4)
    })

    test('processes an infinite generator lazily with map/filter/take', () => {
      let pulled = 0
      const naturals = LazyCollection.make(function* () {
        let n = 1
        while (true) {
          pulled++
          yield n++
        }
      })

      const firstFiveEvenSquares = naturals
        .filter(n => n % 2 === 0)
        .map(n => n * n)
        .take(5)
        .toArray()

      expect(firstFiveEvenSquares).toEqual([4, 16, 36, 64, 100])
      expect(pulled).toBe(10)
    })

    test('first() and contains() short-circuit immediately on infinite streams', () => {
      let pulled = 0
      const stream = LazyCollection.make(function* () {
        let i = 0
        while (true) {
          pulled++
          yield i++
        }
      })

      expect(stream.first(n => n === 7)).toBe(7)
      expect(pulled).toBe(8)

      pulled = 0
      expect(stream.contains(4)).toBe(true)
      expect(pulled).toBe(5)
    })

    test('takeWhile, takeUntil, skip, skipWhile, skipUntil stream accurately', () => {
      expect(LazyCollection.range(1, 10).takeWhile(n => n < 5).toArray()).toEqual([1, 2, 3, 4])
      expect(LazyCollection.range(1, 10).takeUntil(n => n === 4).toArray()).toEqual([1, 2, 3])
      expect(LazyCollection.range(1, 10).takeUntil(4).toArray()).toEqual([1, 2, 3])
      expect(LazyCollection.range(1, 6).skip(3).toArray()).toEqual([4, 5, 6])
      expect(LazyCollection.range(1, 6).skipWhile(n => n < 4).toArray()).toEqual([4, 5, 6])
      expect(LazyCollection.range(1, 6).skipUntil(4).toArray()).toEqual([4, 5, 6])
      expect(LazyCollection.range(1, 6).take(-2).toArray()).toEqual([5, 6])
    })

    test('reject, flatMap, unique, pluck, tapEach, pipe', () => {
      const tapped: number[] = []
      const res = LazyCollection.from([1, 2, 2, 3, 4, 4, 5])
        .reject(n => n % 2 === 0)
        .unique()
        .tapEach(n => tapped.push(n))
        .flatMap(n => [n, n * 10])
        .pipe(lazy => lazy.toArray())

      expect(tapped).toEqual([1, 3, 5])
      expect(res).toEqual([1, 10, 3, 30, 5, 50])

      const users = LazyCollection.from([
        { id: 1, name: 'Ada' },
        { id: 2, name: 'Grace' },
        { id: 1, name: 'Ada Duplicate' },
      ])
      expect(users.unique('id').pluck('name').toArray()).toEqual(['Ada', 'Grace'])
    })

    test('chunk, chunkWhile, sliding', () => {
      expect(LazyCollection.range(1, 5).chunk(2).toArray()).toEqual([[1, 2], [3, 4], [5]])
      expect(() => LazyCollection.range(1, 5).chunk(0)).toThrow(RangeError)

      const letters = LazyCollection.from(['A', 'A', 'B', 'B', 'B', 'C', 'A'])
      // eslint-disable-next-line pickier/no-unused-vars
      expect(letters.chunkWhile((val, idx, chunk) => val === chunk[chunk.length - 1]).toArray()).toEqual([
        ['A', 'A'],
        ['B', 'B', 'B'],
        ['C'],
        ['A'],
      ])

      expect(LazyCollection.range(1, 5).sliding(2).toArray()).toEqual([[1, 2], [2, 3], [3, 4], [4, 5]])
      expect(LazyCollection.range(1, 5).sliding(3, 2).toArray()).toEqual([[1, 2, 3], [3, 4, 5]])
      expect(LazyCollection.range(1, 7).sliding(2, 3).toArray()).toEqual([[1, 2], [4, 5]])
    })

    test('range() stops at an endpoint or when its step rounds back to the current value', () => {
      const limit = 2 ** 53
      for (const sign of [1, -1]) {
        const start = sign * limit
        expect(LazyCollection.range(start, start, sign).take(3).toArray()).toEqual([start])
        expect(LazyCollection.range(start, start + 2 * sign).take(3).toArray()).toEqual([start])
      }
    })

    test('remember() shares one cursor between synchronous and asynchronous readers', async () => {
      for (const syncFirst of [true, false]) {
        let starts = 0
        const source = LazyCollection.make(function* () {
          starts++
          yield* [1, 2, 3]
        }).remember()

        if (syncFirst) {
          expect(source.first()).toBe(1)
          const items = []
          for await (const item of source) items.push(item)
          expect(items).toEqual([1, 2, 3])
        }
        else {
          for await (const item of source) {
            expect(item).toBe(1)
            break
          }
          expect([...source]).toEqual([1, 2, 3])
        }
        expect(starts).toBe(1)
      }
    })

    test('remember() discards failed prefixes before retrying a factory', async () => {
      let attempts = 0
      const flaky = LazyCollection.make(function* () {
        yield 1
        if (++attempts === 1) throw new Error('transient')
        yield 2
      }).remember()
      const paused = flaky[Symbol.iterator]()
      expect(paused.next().value).toBe(1)
      expect(() => flaky.toArray()).toThrow('transient')
      expect(() => paused.next()).toThrow('transient')
      expect(flaky.toArray()).toEqual([1, 2])
      expect(flaky.toArray()).toEqual([1, 2])
      expect(attempts).toBe(2)

      const failing = LazyCollection.make(async function* () {
        yield 1
        throw new Error('persistent')
      }).remember()
      for (let attempt = 0; attempt < 2; attempt++) {
        const seen: number[] = []
        await expect(failing.forEach(item => { seen.push(item) })).rejects.toThrow('persistent')
        expect(seen).toEqual([1])
      }
    })

    test('remember() memoizes iterated elements and resumes upstream without re-running', () => {
      let generated = 0
      const remembered = LazyCollection.make(function* () {
        for (let i = 1; i <= 6; i++) {
          generated++
          yield i * 10
        }
      }).remember()

      // First pass consumes only 2 items
      expect(remembered.take(2).toArray()).toEqual([10, 20])
      expect(generated).toBe(2)

      // Second pass replays 10, 20 from cache and pulls 30, 40 from upstream
      expect(remembered.take(4).toArray()).toEqual([10, 20, 30, 40])
      expect(generated).toBe(4)

      // Third pass exhausts stream (pulls 50, 60 only once)
      expect(remembered.toArray()).toEqual([10, 20, 30, 40, 50, 60])
      expect(generated).toBe(6)

      // Fourth pass reads entirely from cache
      expect(remembered.toArray()).toEqual([10, 20, 30, 40, 50, 60])
      expect(generated).toBe(6)
    })
  })

  describe('terminal operations', () => {
    test('collect, forEach, reduce, count, first, last, sole, contains, sum', () => {
      const lazy = LazyCollection.range(1, 5)

      const collected = lazy.collect()
      expect(collected.all()).toEqual([1, 2, 3, 4, 5])
      expect(collected.sliding(2).all()).toEqual([[1, 2], [2, 3], [3, 4], [4, 5]])

      const seen: number[] = []
      lazy.forEach(n => seen.push(n))
      expect(seen).toEqual([1, 2, 3, 4, 5])

      expect(lazy.reduce((acc, n) => acc + n, 0)).toBe(15)
      expect(lazy.count()).toBe(5)
      expect(lazy.first()).toBe(1)
      expect(lazy.first(n => n > 3)).toBe(4)
      expect(lazy.first(n => n > 99, -1)).toBe(-1)
      expect(lazy.last()).toBe(5)
      expect(lazy.last(n => n < 4)).toBe(3)
      expect(lazy.last(n => n > 99, -1)).toBe(-1)
      expect(lazy.sum()).toBe(15)

      expect(LazyCollection.from([{ v: 10 }, { v: 25 }]).sum('v')).toBe(35)
      expect(LazyCollection.from([{ v: 10 }, { v: 25 }]).sum(item => item.v * 2)).toBe(70)
      expect(LazyCollection.from([{ role: 'admin' }, { role: 'user' }]).contains('role', 'admin')).toBe(true)
      expect(LazyCollection.from([{ role: 'admin' }]).contains('role', 'guest')).toBe(false)

      expect(LazyCollection.from([42]).sole()).toBe(42)
      expect(LazyCollection.range(1, 5).sole(n => n === 3)).toBe(3)
      expect(() => LazyCollection.empty().sole()).toThrow(ItemNotFoundError)
      expect(() => LazyCollection.from([1, 2]).sole()).toThrow(MultipleItemsFoundError)
    })
  })

  describe('async streaming sources (AsyncIterable / AsyncGenerator)', () => {
    test('streams async generators end-to-end without intermediate arrays', async () => {
      let yielded = 0
      const asyncStream = LazyCollection.make(async function* () {
        let i = 1
        while (true) {
          await Promise.resolve()
          yielded++
          yield i++
        }
      })

      const out = await asyncStream
        .filter(n => n % 2 === 1)
        .map(n => n * 3)
        .take(4)
        .toArray()

      expect(out).toEqual([3, 9, 15, 21])
      expect(yielded).toBe(7)
    })

    test('supports for-await-of on both sync and async LazyCollection', async () => {
      const fromSync: number[] = []
      for await (const n of LazyCollection.range(1, 3)) {
        fromSync.push(n)
      }
      expect(fromSync).toEqual([1, 2, 3])

      const asyncLazy = LazyCollection.from(async function* () {
        yield 'x'
        yield 'y'
      })
      const fromAsync: string[] = []
      for await (const item of asyncLazy) {
        fromAsync.push(item)
      }
      expect(fromAsync).toEqual(['x', 'y'])
      expect(() => [...asyncLazy]).toThrow(TypeError)
    })

    test('async terminal methods, async map callback, and async remember()', async () => {
      let pulls = 0
      const remembered = LazyCollection.make(async function* () {
        for (const n of [2, 4, 6, 8]) {
          pulls++
          yield n
        }
      }).remember()

      expect(await remembered.take(2).toArray()).toEqual([2, 4])
      expect(pulls).toBe(2)
      expect(await remembered.sum()).toBe(20)
      expect(pulls).toBe(4)
      expect(await remembered.count()).toBe(4)
      expect(pulls).toBe(4)
      expect(await remembered.first(n => n > 4)).toBe(6)
      expect(await remembered.last()).toBe(8)
      expect(await remembered.sole(n => n === 6)).toBe(6)
      expect(await remembered.contains(8)).toBe(true)
      expect((await remembered.collect()).all()).toEqual([2, 4, 6, 8])

      // Sync source upgraded to async via async mapper
      const mapped = await LazyCollection.range(1, 3)
        .map(async n => n * 100)
        .toArray()
      expect(mapped).toEqual([100, 200, 300])
    })
  })
})

describe('Collection extensions on collect() and standalone helpers', () => {
  test('dot() and undot() flatten and expand nested objects safely', () => {
    const nested = { user: { name: 'Ada', roles: ['admin', 'editor'] }, active: true }
    const flat = dot(nested)
    expect(flat).toEqual({
      'user.name': 'Ada',
      'user.roles.0': 'admin',
      'user.roles.1': 'editor',
      'active': true,
    })

    const expanded = undot({ 'a.b.c': 1, 'a.d': 2, '__proto__.polluted': true })
    expect(expanded).toEqual({ a: { b: { c: 1 }, d: 2 } })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    const roundtrip = collect([{ a: { b: 1, c: { d: 2 } } }]).dot().undot().all()
    expect(roundtrip).toEqual([{ a: { b: 1, c: { d: 2 } } }])
  })

  test('undot() rebuilds the arrays dot() flattened, without touching caller values', () => {
    const nested = { user: { name: 'Ada', roles: ['admin', 'editor'] }, rows: [{ id: 1 }, { id: 2 }] }
    expect(undot(dot(nested))).toEqual(nested)
    // Keys that are not exactly 0..n-1 stay a record.
    expect(undot({ 'o.0': 'x', 'o.k': 1, 'gap.0': 'a', 'gap.2': 'c' })).toEqual({ o: { 0: 'x', k: 1 }, gap: { 0: 'a', 2: 'c' } })
    const given = { z: 1 }
    expect(undot({ p: given, 'p.y': 2 })).toEqual({ p: { z: 1, y: 2 } })
    expect(given).toEqual({ z: 1 })
  })

  test('sliding() works standalone and chained on collect()', () => {
    expect(sliding([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [2, 3], [3, 4], [4, 5]])
    expect(collect([1, 2, 3, 4, 5]).filter(n => n > 1).sliding(2).all()).toEqual([[2, 3], [3, 4], [4, 5]])
    expect(collect([1, 2, 3, 4, 5]).sliding(3, 2).all()).toEqual([[1, 2, 3], [3, 4, 5]])
  })

  test('splitIn() fills earlier groups before assigning remainder to final group', () => {
    expect(splitIn([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 3)).toEqual([
      [1, 2, 3, 4],
      [5, 6, 7, 8],
      [9, 10],
    ])
    expect(collect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]).splitIn(3).all()).toEqual([
      [1, 2, 3, 4],
      [5, 6, 7, 8],
      [9, 10],
    ])
    expect(collect<number>([]).splitIn(3).all()).toEqual([])
  })

  test('ensure() validates primitives, unions, and class constructors', () => {
    class User {
      constructor(public name: string) {}
    }

    expect(collect(['a', 'b']).ensure('string').all()).toEqual(['a', 'b'])
    expect(collect([1, 'two']).ensure(['number', 'string']).count()).toBe(2)
    expect(collect([new User('Ada')]).ensure(User).count()).toBe(1)
    expect(() => collect([1, 'bad']).ensure('number')).toThrow(TypeError)
    expect(() => ensure([new Date(), 'not-date'], Date)).toThrow(TypeError)
  })

  test('multiply() repeats items cleanly', () => {
    expect(multiply([1, 2], 3)).toEqual([1, 2, 1, 2, 1, 2])
    expect(collect(['a', 'b']).multiply(2).all()).toEqual(['a', 'b', 'a', 'b'])
    expect(collect([1, 2]).multiply(0).all()).toEqual([])
  })

  test('pipeInto() and pipeThrough() compose collections cleanly', () => {
    class Summary {
      readonly total: number
      constructor(items: ReturnType<typeof collect<number>>) {
        this.total = items.sum()
      }
    }

    const summary = collect([10, 20, 30]).pipeInto(Summary)
    expect(summary).toBeInstanceOf(Summary)
    expect(summary.total).toBe(60)
    expect(pipeInto(collect([1, 2]), Summary).total).toBe(3)

    const piped = collect([1, 2, 3, 4]).pipeThrough<number>([
      c => c.filter((n: number) => n % 2 === 0),
      c => c.map((n: number) => n * 10),
      c => c.sum(),
    ])
    expect(piped).toBe(60)
    expect(pipeThrough(5, [n => n + 1, n => n * 2])).toBe(12)
  })

  test('chunkWhile() groups consecutive matching elements', () => {
    const chars = ['A', 'A', 'B', 'B', 'C', 'A']
    const expected = [['A', 'A'], ['B', 'B'], ['C'], ['A']]
    // eslint-disable-next-line pickier/no-unused-vars
    expect(chunkWhile(chars, (val, idx, chunk) => val === chunk[chunk.length - 1])).toEqual(expected)
    // eslint-disable-next-line pickier/no-unused-vars
    expect(collect(chars).chunkWhile((val, idx, chunk) => val === chunk[chunk.length - 1]).all()).toEqual(expected)
  })

  test('select() picks only requested keys from each object', () => {
    const rows = [
      { id: 1, name: 'Ada', role: 'admin', secret: 'x' },
      { id: 2, name: 'Grace', role: 'user', secret: 'y' },
    ]
    expect(select(rows, ['id', 'name'])).toEqual([
      { id: 1, name: 'Ada' },
      { id: 2, name: 'Grace' },
    ])
    expect(collect(rows).select(['name', 'role']).all()).toEqual([
      { name: 'Ada', role: 'admin' },
      { name: 'Grace', role: 'user' },
    ])
    expect(collect(rows).select('id', 'name').all()).toEqual([
      { id: 1, name: 'Ada' },
      { id: 2, name: 'Grace' },
    ])
  })

  test('value() retrieves key from the first item with optional default', () => {
    const rows = [
      { email: 'ada@stacksjs.com', active: true },
      { email: 'grace@stacksjs.com', active: false },
    ]
    expect(value(rows, 'email')).toBe('ada@stacksjs.com')
    expect(collect(rows).value('email')).toBe('ada@stacksjs.com')
    expect(collect<{ email?: string }>([]).value('email')).toBeUndefined()
    expect(collect<{ email?: string }>([]).value('email', 'fallback@stacksjs.com')).toBe('fallback@stacksjs.com')
    // Like Laravel, the first item that has a value for the key, not only the first item.
    expect(value([{ b: 1 }, { a: null }, { a: 2 }] as Array<{ a?: number | null, b?: number }>, 'a')).toBe(2)
  })
})
