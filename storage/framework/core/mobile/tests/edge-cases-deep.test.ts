import { afterEach, describe, expect, it } from 'bun:test'
import { bridgePending, callNative, hasNativeMobileHost, isIosUserAgent, nativeFunctionNow, onCraftEvent, subscribeWhenReady, whenBridgeReady } from '../src/bridge'
import { keepBreadcrumb } from '../src/crash-reporting'
import { largeTitleMetrics, observePageScroll, pageScrollTop, pullDistance, resolveScrollHost } from '../src/gestures'
import { indoorVerdict, typedDistanceKm } from '../src/indoor'
import type { RouteFix } from '../src/route'
import { attachHeartRate, createRouteStats, fixDistance, paceLabel, routeReadInterval, speedLabel, usableFixes } from '../src/route'
import { pauseSessionClock, resumeSessionClock, sessionClockElapsed, startSessionClock } from '../src/session-clock'
import { rubberBand, settleSheet, sheetStops } from '../src/sheet-gesture'
import { createSpotlightIndex, placeSpotlightItem, readSpotlightEntries, readSpotlightKinds, spotlightAction, spotlightSlot } from '../src/spotlight'

const originalWindow = globalThis.window
const originalDocument = globalThis.document

afterEach(() => {
  if (originalWindow === undefined) delete (globalThis as Record<string, unknown>).window
  else globalThis.window = originalWindow
  if (originalDocument === undefined) delete (globalThis as Record<string, unknown>).document
  else globalThis.document = originalDocument
})

describe('@stacksjs/mobile deep edge cases', () => {
  describe('bridge SSR safety, prototype-chain protection, and pending bridge races', () => {
    it('is safe in SSR when window is undefined', async () => {
      delete (globalThis as Record<string, unknown>).window
      delete (globalThis as Record<string, unknown>).document
      expect(hasNativeMobileHost()).toBe(false)
      expect(bridgePending()).toBe(false)
      expect(nativeFunctionNow('dialog.confirm')).toBeNull()
      expect(await whenBridgeReady(10)).toBe(false)
      expect(await callNative('dialog.confirm', [], () => 'web')).toBe('web')
      expect(onCraftEvent('test', () => {})).toBeTypeOf('function')
    })

    it('blocks prototype-chain lookups in nativeFunctionNow', () => {
      const host = new EventTarget() as EventTarget & Record<string, unknown>
      host.craft = { dialog: { confirm: () => 'native-ok' } }
      ;(globalThis as Record<string, unknown>).window = host

      expect(nativeFunctionNow('dialog.confirm')?.()).toBe('native-ok')
      expect(nativeFunctionNow('')).toBeNull()
      expect(nativeFunctionNow('toString')).toBeNull()
      expect(nativeFunctionNow('valueOf')).toBeNull()
      expect(nativeFunctionNow('constructor')).toBeNull()
      expect(nativeFunctionNow('__proto__.toString')).toBeNull()
      expect(nativeFunctionNow('dialog.constructor')).toBeNull()
      expect(nativeFunctionNow('dialog..confirm')).toBeNull()
    })

    it('detects iPadOS desktop-class Safari UA with touch points', () => {
      expect(isIosUserAgent({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 5 })).toBe(true)
      expect(isIosUserAgent({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 0 })).toBe(false)
      expect(isIosUserAgent({ userAgent: 'iPhone', platform: 'iPhone', maxTouchPoints: 5 })).toBe(true)
    })

    it('cancels subscribeWhenReady if unsubscribed before craftReady fires', async () => {
      const host = new EventTarget() as EventTarget & Record<string, unknown>
      host.CraftAndroid = {}
      ;(globalThis as Record<string, unknown>).window = host

      let subscribed = false
      const unsub = subscribeWhenReady(() => {
        subscribed = true
        return () => {}
      }, 100)
      unsub()

      host.craft = {}
      host.dispatchEvent(new Event('craftReady'))
      await Bun.sleep(10)
      expect(subscribed).toBe(false)
    })
  })

  describe('route stats, heart-rate matching, and pace/speed formatting', () => {
    it('does not attach heart rates to fixes with NaN timestamps or invalid maxGapMs', () => {
      const fixes: RouteFix[] = [
        { latitude: 40, longitude: -105, accuracy: 5, timestamp: Number.NaN },
        { latitude: 40, longitude: -105, accuracy: 5, timestamp: 10_000 },
      ]
      const samples = [{ timestamp: 10_000, bpm: 155 }]

      const matched = attachHeartRate(fixes, samples)
      expect(matched[0]!.heartRate).toBeUndefined()
      expect(matched[1]!.heartRate).toBe(155)

      // Negative or NaN maxGapMs attaches nothing
      expect(attachHeartRate(fixes, samples, -1)[1]!.heartRate).toBeUndefined()
      expect(attachHeartRate(fixes, samples, Number.NaN)[1]!.heartRate).toBeUndefined()
    })

    it('handles NaN fixes count in routeReadInterval without returning NaN', () => {
      expect(routeReadInterval(3000, Number.NaN, true)).toBe(3000)
      expect(routeReadInterval(3000, Number.POSITIVE_INFINITY, true)).toBe(3000)
      expect(routeReadInterval(3000, 7200, true)).toBe(6000)
      expect(routeReadInterval(3000, 100_000, true)).toBe(30_000)
    })

    it('filters invalid coordinates, deduplicates timestamps, and handles edge pace/speed labels', () => {
      const bad = usableFixes([
        { latitude: 95, longitude: 0, accuracy: 5, timestamp: 1000 },
        { latitude: 40, longitude: 185, accuracy: 5, timestamp: 2000 },
        { latitude: 40, longitude: -105, accuracy: -1, timestamp: 3000 },
        { latitude: 40, longitude: -105, accuracy: 5, timestamp: 4000 },
        { latitude: 40.001, longitude: -105, accuracy: 5, timestamp: 4000 },
      ])
      expect(bad).toHaveLength(1)
      expect(bad[0]!.timestamp).toBe(4000)

      expect(fixDistance({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 0 })).toBe(0)
      expect(paceLabel(null)).toBe('–')
      expect(paceLabel(0)).toBe('–')
      expect(paceLabel(-10)).toBe('–')
      expect(paceLabel(Number.NaN)).toBe('–')
      expect(paceLabel(3601)).toBe('–')
      expect(paceLabel(300)).toBe('5:00')

      expect(speedLabel(null)).toBe('–')
      expect(speedLabel(0)).toBe('–')
      expect(speedLabel(Number.POSITIVE_INFINITY)).toBe('–')
      expect(speedLabel(5)).toBe('18.0')

      const acc = createRouteStats()
      expect(acc.add([])).toMatchObject({ distanceM: 0, fixes: 0 })
    })
  })

  describe('sheet-gesture, gestures, indoor, session-clock, spotlight, and crash-reporting', () => {
    it('settleSheet, sheetStops, and rubberBand stay finite and never throw without dismiss stop', () => {
      expect(rubberBand(-10)).toBe(0)
      expect(rubberBand(Number.NaN)).toBe(0)
      expect(rubberBand(50, 0)).toBe(0)
      expect(rubberBand(50, -100)).toBe(0)
      expect(rubberBand(50, Number.NaN)).toBe(0)

      expect(sheetStops(Number.NaN, Number.NaN, ['medium', 'large'])).toEqual([
        { name: 'large', y: 0 },
        { name: 'medium', y: 0 },
        { name: 'dismiss', y: 1 },
      ])

      // Stops list without an explicit 'dismiss' stop must not throw
      expect(settleSheet({ y: 500, velocity: 0, stops: [{ name: 'large', y: 0 }] })).toBe('large')
      expect(settleSheet({ y: 500, velocity: 2, stops: [{ name: 'large', y: 0 }] })).toBe('large')
      expect(settleSheet({ y: 0, velocity: 0, stops: [] })).toBe('dismiss')
    })

    it('pullDistance, largeTitleMetrics, and resolveScrollHost guard NaN and invalid CSS selectors', () => {
      expect(pullDistance(Number.NaN, 100)).toBe(50)
      expect(pullDistance(0, Number.NaN)).toBe(0)
      expect(largeTitleMetrics(Number.NaN, 52)).toEqual({ progress: 0, stretch: 1 })
      expect(largeTitleMetrics(26, Number.NaN)).toEqual({ progress: 0.5, stretch: 1 })

      ;(globalThis as Record<string, unknown>).window = {
        document: {
          querySelector() {
            throw new DOMException('Invalid selector', 'SyntaxError')
          },
        },
      }
      expect(resolveScrollHost('#123::bad[')).toBeUndefined()
      expect(pageScrollTop(undefined)).toBe(0)
      expect(observePageScroll(() => {}, undefined)).toBeTypeOf('function')
    })

    it('indoorVerdict returns unsure for NaN elapsedS and typedDistanceKm parses international decimals and units', () => {
      expect(indoorVerdict([], Number.NaN)).toBe('unsure')
      expect(indoorVerdict([], Number.POSITIVE_INFINITY)).toBe('unsure')
      expect(indoorVerdict([], 200)).toBe('indoors')

      expect(typedDistanceKm('8,4')).toBe(8.4)
      expect(typedDistanceKm('8400 m')).toBe(8.4)
      expect(typedDistanceKm('5 mi')).toBe(8.047)
      expect(typedDistanceKm('0')).toBe(0)
      expect(typedDistanceKm('')).toBeNull()
      expect(typedDistanceKm('-5')).toBeNull()
      expect(typedDistanceKm('99999 km')).toBeNull()
    })

    it('session-clock handles non-finite timestamps and backwards clocks cleanly', () => {
      expect(startSessionClock(Number.NaN)).toEqual({ startedAt: null, pausedAt: null, pausedMs: 0 })
      const c1 = startSessionClock(10_000)
      const c2 = pauseSessionClock(c1, 5_000) // backwards timestamp clamped to startedAt
      expect(c2.pausedAt).toBe(10_000)
      const c3 = resumeSessionClock(c2, 8_000) // backwards resume adds 0 pause
      expect(c3.pausedMs).toBe(0)
      expect(sessionClockElapsed(c3, Number.NaN)).toBe(0)
      expect(sessionClockElapsed(c3, 15_000)).toBe(5)
    })

    it('spotlight rejects malformed kinds/routes/slots and evicts oldest entry when full', async () => {
      const { kinds, problems } = readSpotlightKinds({
        'bad-slot-name': { slots: 2, route: '/x/:id' },
        'zero-slots': { slots: 0, route: '/x/:id' },
        'huge-slots': { slots: 999, route: '/x/:id' },
        'bad-route': { slots: 2, route: 'relative/:id' },
        'no-id-route': { slots: 2, route: '/static' },
        'trail': { slots: 2, route: '/trails/:id', noun: 'Trail' },
      })
      expect(kinds).toHaveLength(1)
      expect(problems).toHaveLength(5)
      expect(spotlightAction(kinds, 'trail', -1)).toBeNull()
      expect(spotlightAction(kinds, 'trail', 2)).toBeNull()
      expect(spotlightSlot(kinds, 'trail-slot-01')).toBeNull()

      const p1 = placeSpotlightItem(kinds, [], 'trail', { id: 1, name: '  Alpine   Loop  ' }, 100)!
      const p2 = placeSpotlightItem(kinds, p1.entries, 'trail', { id: 2, name: '' }, 200)!
      expect(p2.entry.title).toBe('Trail #2')
      const p3 = placeSpotlightItem(kinds, p2.entries, 'trail', { id: 3, name: 'Summit' }, 300)!
      expect(p3.evicted?.itemId).toBe(1)

      // Corrupted stored entries are safely pruned
      const cleaned = readSpotlightEntries(kinds, [
        null,
        { kind: 'trail', slot: 99, itemId: 1 },
        { kind: 'trail', slot: 0, itemId: -5 },
        { kind: 'trail', slot: 0, itemId: 10, title: 'Valid', donatedAt: 100 },
        { kind: 'trail', slot: 0, itemId: 11, title: 'Duplicate slot' },
      ])
      expect(cleaned).toHaveLength(1)
      expect(cleaned[0]!.itemId).toBe(10)

      // Disabled index is a no-op
      const disabled = createSpotlightIndex({ kinds, enabled: false, bridge: () => ({ register: async () => true }) })
      expect(await disabled.index('trail', { id: 1, name: 'X' })).toBe(false)
    })

    it('keepBreadcrumb filters successful HTTP requests while keeping errors and non-HTTP crumbs', () => {
      expect(keepBreadcrumb({ type: 'navigation', message: '/home', timestamp: 1 } as any)).toBe(true)
      expect(keepBreadcrumb({ type: 'http', message: 'GET /ok', data: { status: 200 }, timestamp: 1 } as any)).toBe(false)
      expect(keepBreadcrumb({ type: 'http', message: 'GET /err', data: { status: 500 }, timestamp: 1 } as any)).toBe(true)
      expect(keepBreadcrumb({ type: 'http', message: 'GET /net', data: { error: true }, timestamp: 1 } as any)).toBe(true)
      expect(keepBreadcrumb({ type: 'http', message: 'GET /zero', data: {}, timestamp: 1 } as any)).toBe(true)
    })
  })
})
