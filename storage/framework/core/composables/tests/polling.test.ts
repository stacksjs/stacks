import { describe, expect, test } from 'bun:test'
import { createPoller, pollDelay } from '../src/polling'

/** A clock the test advances by hand. */
function fakeTimers() {
  let now = 0
  let nextId = 1
  const timers = new Map<number, { at: number, callback: () => void }>()
  return {
    setTimer: (callback: () => void, ms: number) => {
      const id = nextId++
      timers.set(id, { at: now + ms, callback })
      return id
    },
    clearTimer: (handle: unknown) => { timers.delete(handle as number) },
    pending: () => [...timers.values()].map(timer => timer.at - now),
    async advance(ms: number) {
      now += ms

      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) {
          timers.delete(id)
          timer.callback()
        }
      }

      // Let the read's promise chain settle.
      for (let i = 0; i < 5; i++)
        await Promise.resolve()
    },
  }
}

function visibility(initial = true) {
  let visible = initial
  let listener: () => void = () => {}
  return {
    isVisible: () => visible,
    onVisibilityChange: (next: () => void) => {
      listener = next
      return () => { listener = () => {} }
    },
    set(value: boolean) {
      visible = value
      listener()
    },
  }
}

describe('pollDelay', () => {
  test('doubles after each failure up to the ceiling, jittered to 75-125%', () => {
    expect(pollDelay(8000, 0, 64_000, () => 0.5)).toBe(8000)
    expect(pollDelay(8000, 1, 64_000, () => 0.5)).toBe(16_000)
    expect(pollDelay(8000, 3, 64_000, () => 0.5)).toBe(64_000)
    expect(pollDelay(8000, 9, 64_000, () => 0.5)).toBe(64_000)
    expect(pollDelay(8000, 0, 64_000, () => 0)).toBe(6000)
    expect(pollDelay(8000, 0, 64_000, () => 1)).toBe(10_000)
  })
})

describe('createPoller', () => {
  test('reads once per interval while the tab is visible', async () => {
    const clock = fakeTimers()
    const view = visibility()
    let reads = 0
    const poller = createPoller({ run: async () => { reads++ }, intervalMs: 8000, random: () => 0.5, ...clock, ...view })
    poller.start()
    await clock.advance(7999)
    expect(reads).toBe(0)
    await clock.advance(1)
    expect(reads).toBe(1)
    await clock.advance(8000)
    expect(reads).toBe(2)
    poller.stop()
  })

  test('waits while hidden and reads at once when shown again', async () => {
    const clock = fakeTimers()
    const view = visibility()
    let reads = 0
    const poller = createPoller({ run: async () => { reads++ }, intervalMs: 8000, random: () => 0.5, ...clock, ...view })
    poller.start()
    view.set(false)
    await clock.advance(60_000)
    expect(reads).toBe(0)
    expect(clock.pending()).toEqual([])
    view.set(true)
    await clock.advance(0)
    expect(reads).toBe(1)
    expect(clock.pending()).toEqual([8000])
    poller.stop()
  })

  test('backs off on failure and resets after a success', async () => {
    const clock = fakeTimers()
    const view = visibility()
    let fail = true
    const poller = createPoller({ run: async () => { if (fail) throw new Error('down') }, intervalMs: 8000, random: () => 0.5, ...clock, ...view })
    poller.start()
    await clock.advance(8000)
    expect(poller.failures).toBe(1)
    expect(clock.pending()).toEqual([16_000])
    await clock.advance(16_000)
    expect(clock.pending()).toEqual([32_000])
    fail = false
    await clock.advance(32_000)
    expect(poller.failures).toBe(0)
    expect(clock.pending()).toEqual([8000])
    poller.stop()
  })

  test('a run that resolves false counts as a failure', async () => {
    const clock = fakeTimers()
    const poller = createPoller({ run: async () => false, intervalMs: 5000, random: () => 0.5, ...clock, ...visibility() })
    poller.start()
    await poller.poke()
    expect(poller.failures).toBe(1)
    expect(clock.pending()).toEqual([10_000])
    poller.stop()
  })

  test('a poke reads without starting the schedule, and pause holds it until start', async () => {
    const clock = fakeTimers()
    let reads = 0
    const poller = createPoller({ run: async () => { reads++ }, intervalMs: 8000, random: () => 0.5, ...clock, ...visibility() })
    await poller.poke()
    expect(reads).toBe(1)
    expect(clock.pending()).toEqual([])
    poller.start()
    expect(clock.pending()).toEqual([8000])
    poller.pause()
    expect(clock.pending()).toEqual([])
    poller.start()
    await clock.advance(8000)
    expect(reads).toBe(2)
    poller.stop()
  })

  test('a write replaces the pending read without letting a late failure delay the next poll', async () => {
    const clock = fakeTimers()
    const signals: AbortSignal[] = []
    let release: () => void = () => {}
    const poller = createPoller({
      async run(signal) {
        signals.push(signal)

        if (signals.length === 1) {
          await new Promise<void>((resolve) => { release = resolve })
          return false
        }

        return true
      },
      intervalMs: 8000,
      random: () => 0.5,
      ...clock,
      ...visibility(),
    })
    poller.start()
    const first = poller.poke()
    void poller.poke()
    await poller.poke({ supersede: true })
    expect(signals).toHaveLength(2)
    expect(signals[0]!.aborted).toBe(true)
    expect(signals[1]!.aborted).toBe(false)
    await clock.advance(3000)
    release()
    await first
    expect(poller.failures).toBe(0)
    expect(clock.pending()).toEqual([5000])
    await clock.advance(5000)
    expect(signals).toHaveLength(3)
    poller.stop()
    expect(clock.pending()).toEqual([])
  })

  test('never overlaps a read, and stop ends it for good', async () => {
    const clock = fakeTimers()
    let release: () => void = () => {}
    let reads = 0
    const poller = createPoller({
      run: () => { reads++; return new Promise<void>((resolve) => { release = resolve }) },
      intervalMs: 4000,
      random: () => 0.5,
      ...clock,
      ...visibility(),
    })
    const first = poller.poke()
    void poller.poke()
    expect(reads).toBe(1)
    release()
    for (let i = 0; i < 5; i++)
      await Promise.resolve()
    // The poke that arrived mid-read runs once after it.
    expect(reads).toBe(2)
    release()
    await first
    poller.stop()
    expect(clock.pending()).toEqual([])
    await poller.poke()
    expect(reads).toBe(2)
  })

  test('a screen that calls somebody back keeps reading in a hidden tab, more slowly, and at once when it is shown', async () => {
    const clock = fakeTimers()
    const view = visibility(false)
    let reads = 0
    const poller = createPoller({ run: async () => { reads++ }, intervalMs: 8000, hiddenIntervalMs: 15_000, random: () => 0.5, ...clock, ...view })
    poller.start()
    await clock.advance(14_999)
    expect(reads).toBe(0)
    await clock.advance(1)
    expect(reads).toBe(1)
    view.set(true)
    await clock.advance(0)
    expect(reads).toBe(2)
    await clock.advance(8000)
    expect(reads).toBe(3)
    poller.stop()
  })
})

test('positive jitter never exceeds the configured retry ceiling', () => {
  expect(pollDelay(1000, 9, 8000, () => 1)).toBe(8000)
})

test('a queued refresh resolves only after its read and coalesces extra requests', async () => {
  const first = Promise.withResolvers<void>()
  const next = Promise.withResolvers<void>()
  let reads = 0
  const poller = createPoller({ intervalMs: 500, run: () => ++reads === 1 ? first.promise : next.promise })
  const initial = poller.poke()
  let done = false
  const queued = poller.poke().then(() => { done = true })
  const another = poller.poke()
  first.resolve()
  await Bun.sleep(0)
  expect(reads).toBe(2)
  expect(done).toBe(false)
  next.resolve()
  await Promise.all([initial, queued, another])
  expect(done).toBe(true)
  expect(reads).toBe(2)
  poller.stop()
})

test('pause drops a queued refresh and a subsequent manual read still works', async () => {
  const first = Promise.withResolvers<void>()
  let reads = 0
  const poller = createPoller({ intervalMs: 500, run: async () => { reads++; await first.promise } })
  poller.start()
  const initial = poller.poke()
  const queued = poller.poke()
  poller.pause()
  first.resolve()
  await Promise.all([initial, queued])
  expect(reads).toBe(1)
  await poller.poke()
  expect(reads).toBe(2)
  poller.stop()
})

test('an invalid interval never turns into a loop of zero-delay timers', () => {
  const clock = fakeTimers()
  const poller = createPoller({ intervalMs: Number.NaN, run: async () => {}, ...clock, random: () => 0.5 })
  poller.start()
  expect(clock.pending()).toEqual([1000])
  poller.stop()
})

test('hiding a live screen lengthens its next interval immediately, showing it refreshes once', async () => {
  const clock = fakeTimers()
  const view = visibility()
  let reads = 0
  const poller = createPoller({ run: () => { reads++ }, intervalMs: 1000, hiddenIntervalMs: 5000, ...clock, ...view, random: () => 0.5 })
  poller.start()
  view.set(false)
  expect(clock.pending()).toEqual([5000])
  await clock.advance(2000)
  expect(reads).toBe(0)
  view.set(true)
  await clock.advance(0)
  expect(reads).toBe(1)
  expect(clock.pending()).toEqual([1000])
  poller.stop()
})

test('stop aborts the active read and detaches visibility only once', async () => {
  let removals = 0
  const gate = Promise.withResolvers<void>()
  const signals: AbortSignal[] = []
  const poller = createPoller({
    intervalMs: 1000,
    async run(signal) {
      signals.push(signal)
      await gate.promise
      return false
    },
    onVisibilityChange: () => () => { removals++ },
  })
  const running = poller.poke()
  void poller.poke()
  poller.stop()
  poller.stop()
  gate.resolve()
  await running
  expect(signals).toHaveLength(1)
  expect(signals[0]?.aborted).toBe(true)
  expect(poller.failures).toBe(0)
  expect(removals).toBe(1)
})
