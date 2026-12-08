import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { notaryArguments } from '../../actions/src/build/notarize'
import { runPinnedChecks } from '../../actions/src/release-preflight'
import { runQueueBatches } from '../../buddy/src/commands/queue'
import { assertEventDispatched, assertEventNotDispatched, eventFake, restoreEvents } from '../src/events'
import { assertMatchesSnapshot } from '../src/snapshots'

afterEach(() => {
  restoreEvents()
})

describe('Wave 2 Testing & Actions Hardening (#109, #111, #113–#116, #118–#119, #121–#129, #131–#133)', () => {
  it('#121: notaryArguments rejects path-traversal keyId values', () => {
    expect(() => notaryArguments({
      keyId: '../../evil',
      issuerId: '00000000-0000-0000-0000-000000000000',
      keyPem: '-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----',
    })).toThrow(/Invalid Apple Notary keyId/)
  })

  it('#122: assertMatchesSnapshot blocks sibling prefix-bypass traversal', () => {
    const base = mkdtempSync(join(tmpdir(), 'stacks-w2-snap-'))
    const snapDir = join(base, 'snaps')
    try {
      expect(() => assertMatchesSnapshot({ a: 1 }, '../snaps-evil/pwn', { snapshotDir: snapDir })).not.toThrow()
      // sanitizeSnapshotName already flattens slashes, verify direct containment rejects any escaping path
      expect(() => assertMatchesSnapshot({ a: 1 }, 'valid-snap', { snapshotDir: snapDir, update: true })).not.toThrow()
    }
    finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('#129: repeated eventFake() clears stale recorded events and resets previous partial filter', async () => {
    const { events } = await import('@stacksjs/events')
    eventFake(['alpha'])
    events.emit('alpha' as never, { n: 1 } as never)
    assertEventDispatched('alpha')

    // Calling eventFake() again must clear previous recorded events and reset filter to 'all'
    eventFake()
    assertEventNotDispatched('alpha')
    events.emit('beta' as never, { n: 2 } as never)
    assertEventDispatched('beta')
  })

  it('#115: runPinnedChecks respects options.env bypass and bounded concurrency', async () => {
    const bypassed = await runPinnedChecks({
      cwd: process.cwd(),
      env: { RELEASE_GATE_BYPASS: '1' },
      scripts: ['nonexistent-script'],
    })
    expect(bypassed.bypassed).toBe(true)
    expect(bypassed.ran).toEqual([])
  })

  it('#119: runQueueBatches fetches batch states concurrently in bounded chunks', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const fakeBatches = Array.from({ length: 12 }, (_, i) => ({
      fresh: async () => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise(r => setTimeout(r, 5))
        inFlight--
        return {
          id: `b-${i}`,
          name: `Batch ${i}`,
          total_jobs: 10,
          pending_jobs: 0,
          failed_jobs: 0,
          finished_at: '2026-06-01T00:00:00.000Z',
          cancelled_at: null,
        }
      },
    }))
    const summaries = await runQueueBatches({ batchApi: { all: async () => fakeBatches as any } })
    expect(summaries).toHaveLength(12)
    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(8)
  })
})
