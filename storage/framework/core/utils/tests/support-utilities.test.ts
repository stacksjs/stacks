import { afterEach, describe, expect, it } from 'bun:test'
import { Benchmark } from '../src/benchmark'
import { Conditionable, Tappable, unless, when, withConditionable, withTappable } from '../src/conditionable'
import { Lottery } from '../src/lottery'
import { Num, NumberHelper } from '../src/number'
import { Once, once } from '../src/once'
import { Process, ProcessFailedError } from '../src/process'
import { Sleep } from '../src/sleep'
import { Uri } from '../src/uri'

afterEach(() => {
  Once.enable()
  Once.flush()
  Sleep.restore()
  Lottery.determineResultNormally()
  NumberHelper.useLocale('en')
  Process.restore()
})

describe('once() and Once', () => {
  it('memoizes per target object and per callsite', () => {
    let calls = 0
    class Counter {
      value() {
        return once(() => ++calls, this)
      }
    }

    const a = new Counter()
    const b = new Counter()

    expect(a.value()).toBe(1)
    expect(a.value()).toBe(1)
    expect(b.value()).toBe(2)
    expect(b.value()).toBe(2)

    Once.flush()
    expect(a.value()).toBe(3)
    expect(a.value()).toBe(3)
  })

  it('memoizes identical function references and falsy values', () => {
    let count = 0
    const fn = () => {
      count++
      return undefined
    }

    expect(once(fn)).toBeUndefined()
    expect(once(fn)).toBeUndefined()
    expect(count).toBe(1)
  })

  it('respects Once.disable() and Once.enable()', () => {
    let n = 0
    const compute = () => ++n
    const get = () => once(compute)

    expect(get()).toBe(1)
    expect(get()).toBe(1)

    Once.disable()
    expect(Once.isEnabled()).toBe(false)
    expect(get()).toBe(2)
    expect(get()).toBe(3)

    Once.enable()
    expect(Once.isEnabled()).toBe(true)
    expect(get()).toBe(1) // still cached from before disable
  })
})

describe('Sleep', () => {
  it('supports fluent durations, faking, time sync, and assertions', async () => {
    Sleep.fake(true)
    const start = Sleep.now()

    const hookDurations: number[] = []
    Sleep.whenFakingSleep(ms => {
      hookDurations.push(ms)
    })

    await Sleep.for(250).milliseconds()
    await Sleep.for(2).seconds()
    await Sleep.for(1).minute().and(30).seconds()
    await Sleep.for(1).hour()
    await Sleep.usleep(5000)

    expect(Sleep.now() - start).toBe(250 + 2000 + 90_000 + 3_600_000 + 5)
    expect(hookDurations).toEqual([250, 2000, 90_000, 3_600_000, 5])

    Sleep.assertSlept()
    Sleep.assertSleptTimes(5)
    Sleep.assertSlept(ms => ms === 2000, 1)
    Sleep.assertSequence([
      Sleep.for(250).milliseconds(),
      Sleep.for(2).seconds(),
      90_000,
      ms => ms === 3_600_000,
      5,
    ])
  })

  it('supports Sleep.until(), when(), unless(), while(), and assertNeverSlept()', async () => {
    Sleep.fake(true)
    Sleep.assertNeverSlept()

    await Sleep.for(100).ms().when(false)
    await Sleep.for(100).ms().unless(true)
    Sleep.assertNeverSlept()

    let ticks = 0
    await Sleep.for(50).ms().while(() => ticks++ < 3)
    Sleep.assertSleptTimes(3)

    const target = new Date(Sleep.now() + 1500)
    await Sleep.until(target)
    Sleep.assertSlept(ms => ms >= 1400 && ms <= 1600, 1)
  })

  it('performs real short sleep after Sleep.restore()', async () => {
    Sleep.fake()
    Sleep.restore()
    const start = performance.now()
    await Sleep.for(15).milliseconds()
    expect(performance.now() - start).toBeGreaterThanOrEqual(10)
  })
})

describe('Benchmark', () => {
  it('measures sync and async callbacks, arrays, and maps', async () => {
    const single = Benchmark.measure(() => {
      let sum = 0
      for (let i = 0; i < 100; i++) sum += i
      return sum
    }, 3)
    expect(typeof single).toBe('number')
    expect(single as number).toBeGreaterThanOrEqual(0)

    const map = Benchmark.measure({
      fast: () => 1 + 1,
      alsoFast: () => 2 * 2,
    }, 2) as Record<string, number>
    expect(typeof map.fast).toBe('number')
    expect(typeof map.alsoFast).toBe('number')

    const asyncMs = await Benchmark.measure(async () => {
      await Bun.sleep(5)
    })
    expect(asyncMs).toBeGreaterThanOrEqual(3)
  })

  it('returns [value, duration] from Benchmark.value() and formats via Benchmark.dd()', async () => {
    const [val, ms] = Benchmark.value(() => 'hello')
    expect(val).toBe('hello')
    expect(ms).toBeGreaterThanOrEqual(0)

    const [asyncVal, asyncMs] = await Benchmark.value(async () => {
      await Bun.sleep(2)
      return 42
    })
    expect(asyncVal).toBe(42)
    expect(asyncMs).toBeGreaterThanOrEqual(1)

    let dumped: unknown
    const formatted = Benchmark.dd({ a: () => 1 }, 1, (out) => {
      dumped = out
    }) as Record<string, string>
    expect(formatted.a).toMatch(/^\d+\.\d{3}ms$/)
    expect(dumped).toEqual(formatted)
  })
})

describe('Lottery', () => {
  it('supports odds, float probability, winner/loser callbacks, choose(n), and deterministic controls', () => {
    Lottery.fix([true, false, true])
    const results = Lottery.odds(1, 10)
      .winner(() => 'WIN')
      .loser(() => 'LOSE')
      .choose(3)
    expect(results).toEqual(['WIN', 'LOSE', 'WIN'])

    Lottery.alwaysWin(() => {
      expect(Lottery.odds(0.01).choose()).toBe(true)
    })

    Lottery.alwaysLose()
    expect(Lottery.odds(0.99).choose()).toBe(false)

    Lottery.determineResultNormally()
    expect(Lottery.odds(1, 1).choose()).toBe(true)
    expect(Lottery.odds(0, 10).choose()).toBe(false)
    expect(Lottery.odds(1).choose()).toBe(true)
    expect(Lottery.odds(0).choose()).toBe(false)

    expect(() => Lottery.odds(-1, 10)).toThrow(RangeError)
    expect(() => Lottery.odds(1, 0)).toThrow(RangeError)
    expect(() => Lottery.odds(1.5)).toThrow(RangeError)
  })
})

describe('Conditionable and Tappable', () => {
  it('supports standalone when() and unless()', () => {
    expect(when(true, () => 'yes', () => 'no')).toBe('yes')
    expect(when(false, () => 'yes', () => 'no')).toBe('no')
    expect(when('hi', v => v.toUpperCase())).toBe('HI')
    expect(unless(false, () => 'ran')).toBe('ran')
    expect(unless(true, () => 'ran', () => 'fallback')).toBe('fallback')
  })

  it('supports Conditionable and Tappable base classes and mixins', () => {
    class Builder extends withTappable(withConditionable(class {
      items: string[] = []
      add(v: string) {
        this.items.push(v)
        return this
      }
    })) {}

    const tapped: string[][] = []
    const builder = new Builder()
      .when(true, b => b.add('a'))
      .when(false, b => b.add('b'), b => b.add('c'))
      .unless(false, b => b.add('d'))
      .tap(b => tapped.push([...b.items]))
      .tap().add('e')

    expect(builder.items).toEqual(['a', 'c', 'd', 'e'])
    expect(tapped).toEqual([['a', 'c', 'd']])

    const cond = new Conditionable()
    expect(cond.when(true, () => 'override')).toBe('override')

    const tappable = new Tappable()
    expect(tappable.tap(() => {})).toBe(tappable)
  })
})

describe('NumberHelper / Num', () => {
  it('does not shadow global Number and implements full formatting suite', () => {
    expect(typeof Number('42')).toBe('number')
    expect(Num).toBe(NumberHelper)

    expect(Num.format(1234567.89, 2)).toBe('1,234,567.89')
    expect(Num.percentage(10)).toBe('10%')
    expect(Num.percentage(10, 2)).toBe('10.00%')
    expect(Num.percentage(10.123, 0, 2)).toBe('10.12%')
    expect(Num.currency(1000, 'USD', 'en-US')).toBe('$1,000.00')
    expect(Num.fileSize(1024)).toBe('1 KB')
    expect(Num.fileSize(1024 * 1024 * 1.5, 1)).toBe('1.5 MB')
    expect(Num.abbreviate(1000)).toBe('1K')
    expect(Num.abbreviate(1_500_000, 1)).toBe('1.5M')
    expect(Num.forHumans(1_000_000)).toBe('1 million')
    expect(Num.forHumans(2_500_000_000, 1)).toBe('2.5 billion')
    expect(Num.ordinal(1)).toBe('1st')
    expect(Num.ordinal(2)).toBe('2nd')
    expect(Num.ordinal(3)).toBe('3rd')
    expect(Num.ordinal(11)).toBe('11th')
    expect(Num.ordinal(22)).toBe('22nd')
    expect(Num.spell(42)).toBe('forty-two')
    expect(Num.spell(102)).toBe('one hundred two')
    expect(Num.spell(10.5)).toBe('ten point five')
    expect(Num.spell(5, 'en', 10)).toBe('5')
    expect(Num.spell(15, 'en', undefined, 10)).toBe('15')
    expect(Num.spellOrdinal(1)).toBe('first')
    expect(Num.spellOrdinal(21)).toBe('twenty-first')
    expect(Num.spellOrdinal(100)).toBe('one hundredth')
    expect(Num.clamp(15, 0, 10)).toBe(10)
    expect(Num.clamp(-5, 0, 10)).toBe(0)
    expect(Num.pairs(25, 10)).toEqual([[0, 9], [10, 19], [20, 25]])
    expect(Num.trim(12.30)).toBe(12.3)

    const german = Num.withLocale('de-DE', () => Num.format(1234.56, 2))
    expect(german).toBe('1.234,56')
    expect(Num.defaultLocale()).toBe('en')
  })
})

describe('Uri', () => {
  it('parses and mutates URIs immutably', () => {
    const original = Uri.of('https://example.com:8080/posts/42?page=2&tag=ts#comments')

    expect(original.scheme()).toBe('https')
    expect(original.host()).toBe('example.com')
    expect(original.port()).toBe(8080)
    expect(original.path()).toBe('/posts/42')
    expect(original.pathSegments()).toEqual(['posts', '42'])
    expect(original.query().integer('page')).toBe(2)
    expect(original.query().string('tag')).toBe('ts')
    expect(original.fragment()).toBe('comments')

    const mutated = original
      .withScheme('http')
      .withHost('stacksjs.com')
      .withPort(null)
      .withPath('/docs/uri')
      .withQuery({ sort: 'asc' })
      .withQueryIfMissing({ page: 99, limit: 20 })
      .withoutQuery('tag')
      .pushOntoQuery('tags', ['a', 'b'])
      .pushOntoQuery('tags', 'c')
      .withFragment('usage')

    // Original must remain untouched
    expect(original.host()).toBe('example.com')
    expect(original.query().get('sort')).toBeUndefined()

    expect(mutated.scheme()).toBe('http')
    expect(mutated.host()).toBe('stacksjs.com')
    expect(mutated.port()).toBeNull()
    expect(mutated.path()).toBe('/docs/uri')
    expect(mutated.query().integer('page')).toBe(2)
    expect(mutated.query().integer('limit')).toBe(20)
    expect(mutated.query().has('tag')).toBe(false)
    expect(mutated.query().get('tags')).toEqual(['a', 'b', 'c'])
    expect(mutated.fragment()).toBe('usage')
    expect(mutated.decode()).toContain('tags[]=a&tags[]=b&tags[]=c')

    const replaced = mutated.replaceQuery({ fresh: '1' })
    expect(replaced.query().all()).toEqual({ fresh: '1' })
    expect(replaced.toString()).toBe('http://stacksjs.com/docs/uri?fresh=1#usage')
  })
})

describe('Process', () => {
  it('executes real commands, pipes, and concurrent pools via Bun.spawn', async () => {
    const res = await Process.env({ GREETING: 'stacks' }).run('echo "hello $GREETING"')
    expect(res.successful()).toBe(true)
    expect(res.exitCode()).toBe(0)
    expect(res.output().trim()).toBe('hello stacks')
    expect(res.seeInOutput('stacks')).toBe(true)

    const piped = await Process.pipe([
      'printf "hello world"',
      'tr a-z A-Z',
    ])
    expect(piped.successful()).toBe(true)
    expect(piped.output()).toBe('HELLO WORLD')

    const pool = await Process.pool((p) => {
      p.as('first').command('printf "one"')
      p.as('second').command('printf "two"')
    })
    expect(pool.successful()).toBe(true)
    expect(pool.get('first')?.output()).toBe('one')
    expect(pool.get('second')?.output()).toBe('two')

    const invoked = Process.start('printf "async-ok"')
    expect(invoked.id).not.toBeNull()
    const waited = await invoked.wait()
    expect(waited.output()).toBe('async-ok')
  })

  it('supports faking, sequences, stray process prevention, and assertions', async () => {
    Process.fake({
      'git status': Process.result({ output: 'On branch main\n', exitCode: 0 }),
      'deploy *': Process.sequence()
        .push(Process.result({ output: 'attempt 1 failed', errorOutput: 'timeout', exitCode: 1 }))
        .push(Process.result({ output: 'deployed!', exitCode: 0 })),
    }).preventStrayProcesses()

    Process.assertNothingRan()

    const status = await Process.run('git status')
    expect(status.output()).toBe('On branch main\n')

    const first = await Process.run('deploy prod')
    expect(first.failed()).toBe(true)
    expect(() => first.throw()).toThrow(ProcessFailedError)

    const second = await Process.run('deploy prod')
    expect(second.successful()).toBe(true)
    expect(second.output()).toBe('deployed!')

    await expect(Process.run('rm -rf /stray')).rejects.toThrow(/stray process/i)

    Process.assertRan('git status')
    Process.assertRanTimes('deploy *', 2)
    Process.assertRan((proc, res) => proc.getCommand() === 'deploy prod' && res.successful())
    Process.assertNotRan('docker build .')
    Process.assertDidntRun('npm publish')
  })
})
