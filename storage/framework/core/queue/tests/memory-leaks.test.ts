import { describe, expect, spyOn, test } from 'bun:test'
import { log } from '@stacksjs/logging'
import { WorkerTracker } from '../src/events'
import { calculateNextRun, getCronParts } from '../src/scheduler'

describe('queue memory leak bounds', () => {
  test('WorkerTracker deletes stopped workers from active map and caps recently stopped workers at 200', () => {
    const tracker = new WorkerTracker()

    for (let i = 1; i <= 350; i++) {
      tracker.register(`worker-${i}`, 'default')
      tracker.markActive(`worker-${i}`)
      tracker.recordCompletion(`worker-${i}`)
      tracker.unregister(`worker-${i}`)
    }

    // Active map is empty; stopped map is bounded to 200 (most recent 200 kept)
    expect(tracker.getActive()).toHaveLength(0)
    expect(tracker.getStopped()).toHaveLength(200)
    expect(tracker.getAll()).toHaveLength(200)

    const ids = tracker.getStopped().map(w => w.id)
    expect(ids[0]).toBe('worker-151')
    expect(ids[ids.length - 1]).toBe('worker-350')
    expect(tracker.getStopped().every(w => w.status === 'stopped')).toBe(true)

    // Registering a fresh active worker keeps it separate from the stopped ring
    tracker.register('worker-live', 'emails')
    expect(tracker.getActive()).toHaveLength(1)
    expect(tracker.getAll()).toHaveLength(201)
  })

  test('scheduler bounds warnedInvalidCron at 500 entries and handles timezone caching cleanly', () => {
    const warned: string[] = []
    const spy = spyOn(log, 'warn').mockImplementation((msg) => { warned.push(String(msg)) })
    try {
      // Feed 550 distinct invalid cron expressions -> exceeds the 500 cap
      for (let i = 0; i < 550; i++) {
        const next = calculateNextRun(`invalid-${i} * * * *`)
        expect(next).toBeNull()
      }
      expect(warned.length).toBe(550)

      // The 549th expression is still cached -> should NOT warn again
      calculateNextRun('invalid-549 * * * *')
      expect(warned.length).toBe(550)

      // The 0th expression was evicted when cache capped at 500 -> warns again
      calculateNextRun('invalid-0 * * * *')
      expect(warned.length).toBe(551)
    }
    finally {
      spy.mockRestore()
    }

    // Exercise timezone formatter cache across valid IANA zones
    const zones = ['UTC', 'America/New_York', 'Europe/London', 'Asia/Tokyo', 'Australia/Sydney']
    const sampleDate = new Date('2026-06-15T12:30:00.000Z')
    for (const tz of zones) {
      const parts = getCronParts(sampleDate, tz)
      expect(parts.minute).toBe(30)
    }
  })
})
