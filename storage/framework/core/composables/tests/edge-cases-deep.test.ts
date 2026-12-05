import { ref, watch } from '@stacksjs/stx'
import { afterEach, describe, expect, it } from 'bun:test'
import { cloneSnapshot, isRef, toValue, unref } from '../src/_shared'
import { computedAsync } from '../src/computedAsync'
import { formatTimeAgo } from '../src/formatTimeAgo'
import { syncRef, syncRefs } from '../src/syncRef'
import { until } from '../src/until'
import { useAsyncQueue } from '../src/useAsyncQueue'
import { useCounter } from '../src/useCounter'
import { useCycleList } from '../src/useCycleList'
import { useEventBus } from '../src/useEventBus'
import { useMemoize } from '../src/useMemoize'
import { useOffsetPagination } from '../src/useOffsetPagination'
import { useRefHistory } from '../src/useRefHistory'
import { useStepper } from '../src/useStepper'
import { useStorage } from '../src/useStorage'
import { useUrlSearchParams } from '../src/useUrlSearchParams'
import { useVirtualList } from '../src/useVirtualList'
import { watchAtMost } from '../src/watchAtMost'
import { watchOnce } from '../src/watchOnce'

const originalWindow = globalThis.window
const originalLocalStorage = globalThis.localStorage

afterEach(() => {
  if (originalWindow === undefined) delete (globalThis as Record<string, unknown>).window
  else globalThis.window = originalWindow
  if (originalLocalStorage === undefined) delete (globalThis as Record<string, unknown>).localStorage
  else globalThis.localStorage = originalLocalStorage
})

describe('@stacksjs/composables deep edge cases', () => {
  describe('formatTimeAgo boundary and invalid-date edge cases', () => {
    it('returns empty string for invalid dates instead of "NaN year ago"', () => {
      expect(formatTimeAgo(new Date('invalid'))).toBe('')
      expect(formatTimeAgo('not-a-real-date')).toBe('')
      expect(formatTimeAgo(Number.NaN)).toBe('')
    })

    it('never produces "0 month ago" at 28-29 days or "0 year ago" at 360-364 days', () => {
      const dayMs = 86_400_000
      const twentyEightDaysAgo = new Date(Date.now() - 28 * dayMs - 10_000)
      const twentyNineDaysAgo = new Date(Date.now() - 29 * dayMs - 10_000)
      const threeSixtyDaysAgo = new Date(Date.now() - 360 * dayMs - 10_000)
      const threeSixtyFourDaysAgo = new Date(Date.now() - 364 * dayMs - 10_000)

      expect(formatTimeAgo(twentyEightDaysAgo)).toBe('4 weeks ago')
      expect(formatTimeAgo(twentyNineDaysAgo)).toBe('4 weeks ago')
      expect(formatTimeAgo(threeSixtyDaysAgo)).toBe('12 months ago')
      expect(formatTimeAgo(threeSixtyFourDaysAgo)).toBe('12 months ago')

      const futureTwentyEightDays = new Date(Date.now() + 28 * dayMs + 60_000)
      expect(formatTimeAgo(futureTwentyEightDays)).toBe('in 4 weeks')
    })
  })

  describe('useEventBus re-entrancy and snapshot dispatch', () => {
    it('removes once() listener before invoking it so re-entrant emit does not double-fire or recurse', () => {
      const bus = useEventBus<number>(Symbol('reentrant'))
      const seen: number[] = []

      bus.once((n) => {
        seen.push(n)
        if (n === 1) bus.emit(2)
      })

      bus.emit(1)
      expect(seen).toEqual([1])
      bus.reset()
    })

    it('does not invoke a listener added mid-emit during the same emit pass', () => {
      const bus = useEventBus<string>(Symbol('mid-emit'))
      const lateCalls: string[] = []
      let added = false

      bus.on(() => {
        if (!added) {
          added = true
          bus.on(ev => lateCalls.push(ev))
        }
      })

      bus.emit('first')
      expect(lateCalls).toEqual([])
      bus.emit('second')
      expect(lateCalls).toEqual(['second'])
      bus.reset()
    })
  })

  describe('watchAtMost, watchOnce, syncRef, and useRefHistory resilience', () => {
    it('watchAtMost handles count <= 0 and NaN without leaking watchers, and stops after exact count', async () => {
      const src = ref(0)
      const zeroCalls: number[] = []
      const w0 = watchAtMost(src, v => zeroCalls.push(v), 0)
      const wNeg = watchAtMost(src, v => zeroCalls.push(v), -3)
      const wNan = watchAtMost(src, v => zeroCalls.push(v), Number.NaN)
      src.value = 1
      await Promise.resolve()
      expect(zeroCalls).toEqual([])
      expect(w0.remaining.value).toBe(0)
      expect(wNeg.remaining.value).toBe(0)
      expect(wNan.remaining.value).toBe(0)

      const seen: number[] = []
      const w2 = watchAtMost(src, v => seen.push(v), 2)
      src.value = 2
      await Promise.resolve()
      src.value = 3
      await Promise.resolve()
      src.value = 4
      await Promise.resolve()
      expect(seen).toEqual([2, 3])
      expect(w2.remaining.value).toBe(0)
    })

    it('watchOnce stops immediately and allows pre-trigger cancellation', async () => {
      const src = ref('a')
      const seen: string[] = []
      const stop = watchOnce(src, v => seen.push(v))
      stop()
      src.value = 'b'
      await Promise.resolve()
      expect(seen).toEqual([])

      watchOnce(src, v => seen.push(v))
      src.value = 'c'
      await Promise.resolve()
      src.value = 'd'
      await Promise.resolve()
      expect(seen).toEqual(['c'])
    })

    it('syncRef suppresses echo loops and recovers syncing flag in finally even when a downstream watcher throws', () => {
      const left = ref(1)
      const right = ref(1)
      let failOnce = true
      watch(right, () => {
        if (failOnce) {
          failOnce = false
          throw new Error('downstream boom')
        }
      }, { flush: 'sync' })

      const stop = syncRef(left, right)
      expect(() => { left.value = 2 }).toThrow('downstream boom')
      // Subsequent syncs must still work (syncing flag must not be stuck true!)
      left.value = 3
      expect(right.value).toBe(3)
      right.value = 4
      expect(left.value).toBe(4)
      stop()

      const a = ref('x')
      const b = ref('y')
      const target = ref('')
      const stopMulti = syncRefs([a, b], target)
      a.value = 'a1'
      expect(target.value).toBe('a1')
      b.value = 'b1'
      expect(target.value).toBe('b1')
      stopMulti()
    })

    it('useRefHistory enforces minimum capacity >= 1, preserves redoStack across undo/redo, and recovers from throwing watchers', async () => {
      const src = ref(0)
      const hist = useRefHistory(src, { capacity: 0 })
      src.value = 1
      src.value = 2
      expect(hist.history.value).toHaveLength(1)
      expect(hist.last.value.snapshot).toBe(2)

      // Verify undo does not trigger auto-commit on the next microtask and preserves redoStack
      const srcUndo = ref('a')
      const histUndo = useRefHistory(srcUndo)
      srcUndo.value = 'b'
      srcUndo.value = 'c'
      histUndo.undo()
      await Promise.resolve()
      expect(srcUndo.value).toBe('b')
      expect(histUndo.canRedo.value).toBe(true)
      histUndo.redo()
      await Promise.resolve()
      expect(srcUndo.value).toBe('c')
      expect(histUndo.canRedo.value).toBe(false)

      const src2 = ref(10)
      const hist2 = useRefHistory(src2)
      src2.value = 20
      let throwOnce = true
      watch(src2, () => {
        if (throwOnce) {
          throwOnce = false
          throw new Error('undo observer failed')
        }
      }, { flush: 'sync' })

      expect(() => hist2.undo()).toThrow('undo observer failed')
      // Auto-commit must still work after the throwing undo
      src2.value = 30
      expect(hist2.last.value.snapshot).toBe(30)
      expect(hist2.canUndo.value).toBe(true)
    })
  })

  describe('useCycleList, useStepper, useOffsetPagination, and useVirtualList bounds', () => {
    it('useCycleList ignores NaN/Infinity and truncates fractional indices', () => {
      const cycle = useCycleList(['a', 'b', 'c'])
      expect(cycle.go(Number.NaN)).toBe('a')
      expect(cycle.next(Number.POSITIVE_INFINITY)).toBe('a')
      expect(cycle.go(1.9)).toBe('b')
      expect(cycle.index.value).toBe(1)
      expect(cycle.prev(Number.NaN)).toBe('b')
    })

    it('useStepper ignores non-integer indices and reports isLast=true for empty step lists', () => {
      const stepper = useStepper(['s1', 's2', 's3'])
      stepper.goToIndex(1.5)
      expect(stepper.index.value).toBe(0)
      expect(stepper.current.value).toBe('s1')
      stepper.goToIndex(Number.NaN)
      expect(stepper.index.value).toBe(0)

      const empty = useStepper<string>([])
      expect(empty.isFirst.value).toBe(true)
      expect(empty.isLast.value).toBe(true)
    })

    it('useOffsetPagination guards invalid pageSize/total and clamps currentPage when total shrinks', () => {
      const total = ref(100)
      const pager = useOffsetPagination({ total, pageSize: 10, page: 5 })
      expect(pager.pageCount.value).toBe(10)
      expect(pager.currentPage.value).toBe(5)

      // Shrinking total clamps currentPage into valid range [1, pageCount]
      total.value = 15
      expect(pager.pageCount.value).toBe(2)
      expect(pager.currentPage.value).toBe(2)
      expect(pager.isLastPage.value).toBe(true)

      // Zero or NaN pageSize must not produce Infinity or NaN pageCount
      pager.currentPageSize.value = 0
      expect(Number.isFinite(pager.pageCount.value)).toBe(true)
      expect(pager.pageCount.value).toBe(15)

      pager.currentPageSize.value = Number.NaN
      expect(Number.isFinite(pager.pageCount.value)).toBe(true)
    })

    it('useVirtualList validates itemHeight and clamps scrollTo and wrapper heights to non-negative values', () => {
      expect(() => useVirtualList([1, 2, 3], { itemHeight: 0 })).toThrow(RangeError)
      expect(() => useVirtualList([1, 2, 3], { itemHeight: -10 })).toThrow(RangeError)
      expect(() => useVirtualList([1, 2, 3], { itemHeight: Number.NaN })).toThrow(RangeError)

      const items = ref(Array.from({ length: 20 }, (_, i) => `row-${i}`))
      const vl = useVirtualList(items, { itemHeight: 40, overscan: -5 })
      vl.scrollTo(-10)
      expect(vl.wrapperProps.value.style.marginTop).toBe('0px')
      expect(Number.parseInt(vl.wrapperProps.value.style.height, 10)).toBeGreaterThanOrEqual(0)

      vl.scrollTo(9999)
      expect(Number.parseInt(vl.wrapperProps.value.style.height, 10)).toBeGreaterThanOrEqual(0)

      vl.scrollTo(Number.NaN)
      expect(vl.wrapperProps.value.style.marginTop).not.toContain('NaN')
    })
  })

  describe('computedAsync, until, useAsyncQueue, useMemoize, cloneSnapshot, storage, and URL params', () => {
    it('computedAsync discards stale out-of-order async results', async () => {
      const dep = ref(1)
      let resolveFirst!: (v: string) => void
      let resolveSecond!: (v: string) => void

      const out = computedAsync(() => {
        if (dep.value === 1)
          return new Promise<string>(r => { resolveFirst = r })
        return new Promise<string>(r => { resolveSecond = r })
      }, 'init', [dep])

      dep.value = 2
      await Promise.resolve()
      resolveSecond('second')
      await Bun.sleep(5)
      expect(out.value).toBe('second')

      // Stale first resolution must NOT overwrite newer 'second'
      resolveFirst('stale-first')
      await Bun.sleep(5)
      expect(out.value).toBe('second')
    })

    it('until resolves immediately when matched, supports timeout + throwOnTimeout, and negations', async () => {
      const val = ref<number | null>(Number.NaN)
      expect(Number.isNaN(await until(val).toBeNaN())).toBe(true)

      const num = ref(1)
      await expect(until(num).toBe(99, { timeout: 15, throwOnTimeout: true })).rejects.toThrow('Timeout')
      expect(await until(num).toBe(99, { timeout: 15, throwOnTimeout: false })).toBe(1)

      const waiter = until(num).not.toBe(1)
      num.value = 2
      expect(await waiter).toBe(2)
    })

    it('useAsyncQueue continues after rejected tasks and marks isFinished when done', async () => {
      const queue = useAsyncQueue<string>([
        async () => 'ok-1',
        async () => { throw new Error('step-2-failed') },
        async () => 'ok-3',
      ])
      await until(queue.isFinished).toBe(true)
      expect(queue.result.value[0]).toEqual({ state: 'fulfilled', data: 'ok-1' })
      expect(queue.result.value[1]!.state).toBe('rejected')
      expect(queue.result.value[2]).toEqual({ state: 'fulfilled', data: 'ok-3' })
    })

    it('cloneSnapshot handles circular references, Maps, Sets, and Dates, and helpers unwrap refs/getters', () => {
      const circular: Record<string, unknown> = {
        date: new Date('2026-01-01T00:00:00Z'),
        map: new Map([['a', 1]]),
        set: new Set([1, 2]),
      }
      circular.self = circular

      const cloned = cloneSnapshot(circular)
      expect(cloned).not.toBe(circular)
      expect(cloned.self).toBe(cloned)
      expect(cloned.date).toBeInstanceOf(Date)
      expect((cloned.map as Map<string, number>).get('a')).toBe(1)
      expect((cloned.set as Set<number>).has(2)).toBe(true)

      const r = ref(42)
      expect(isRef(r)).toBe(true)
      expect(isRef(null as any)).toBe(false)
      expect(unref(r)).toBe(42)
      expect(toValue(() => 99)).toBe(99)
    })

    it('useUrlSearchParams blocks prototype pollution keys and works safely in SSR without window', () => {
      delete (globalThis as Record<string, unknown>).window
      const sp = useUrlSearchParams('history', { initialValue: { page: '1', __proto__: 'bad', constructor: 'bad' } as any })
      expect(sp.get('page')).toBe('1')
      expect(sp.get('__proto__')).toBeNull()
      expect(sp.get('constructor')).toBeNull()
      expect(sp.get('toString')).toBeNull()

      sp.set('__proto__', 'hack')
      sp.set('q', 'hello')
      expect(sp.get('q')).toBe('hello')
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
      sp.delete('q')
      expect(sp.get('q')).toBeNull()
    })

    it('useStorage and useMemoize and useCounter behave cleanly under SSR/partial window and cache operations', () => {
      delete (globalThis as Record<string, unknown>).window
      delete (globalThis as Record<string, unknown>).localStorage

      const stored = useStorage('k', 'default')
      expect(stored.value).toBe('default')
      stored.value = 'next'
      expect(stored.value).toBe('next')

      // Partial window without addEventListener must not throw
      ;(globalThis as Record<string, unknown>).window = {}
      const storedPartial = useStorage('k2', 123)
      expect(storedPartial.value).toBe(123)

      let calls = 0
      const memo = useMemoize((a: number, b: number) => {
        calls++
        return a + b
      })
      expect(memo(2, 3)).toBe(5)
      expect(memo(2, 3)).toBe(5)
      expect(calls).toBe(1)
      expect(memo.load(2, 3)).toBe(5)
      expect(calls).toBe(2)
      memo.delete(2, 3)
      expect(memo(2, 3)).toBe(5)
      expect(calls).toBe(3)
      memo.clear()
      expect(memo.cache.size).toBe(0)

      const counter = useCounter(5, { min: 0, max: 10 })
      expect(counter.inc(100)).toBe(10)
      expect(counter.dec(100)).toBe(0)
    })
  })
})
