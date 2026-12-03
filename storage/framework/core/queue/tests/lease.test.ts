import { afterEach, describe, expect, it } from 'bun:test'
import { describeReservation, getReservationTtlSec } from '../src/lease'
import { validLease } from '../src/job'

// stacksjs/stacks#3572: how a reserved row stands against its lease, as
// `buddy queue:status` shows it and the sweep judges it.
const ttl = process.env.STACKS_QUEUE_RESERVATION_TTL_SEC
afterEach(() => {
  if (ttl === undefined)
    delete process.env.STACKS_QUEUE_RESERVATION_TTL_SEC
  else
    process.env.STACKS_QUEUE_RESERVATION_TTL_SEC = ttl
})

describe('reservation leases', () => {
  it('judges an unleased row by the reservation TTL', () => {
    process.env.STACKS_QUEUE_RESERVATION_TTL_SEC = '600'
    expect(getReservationTtlSec()).toBe(600)
    expect(describeReservation({ reserved_at: 1_000, payload: JSON.stringify({ jobName: 'A' }) }, 1_100))
      .toEqual({ sinceHeartbeatSec: 100, leaseSec: 600, expiresInSec: 500 })
  })

  it('judges a leased row by its own lease, and reports it overdue', () => {
    expect(describeReservation({ reserved_at: 1_000, payload: JSON.stringify({ jobName: 'A', _queueLeaseSec: 60 }) }, 1_090))
      .toEqual({ sinceHeartbeatSec: 90, leaseSec: 60, expiresInSec: -30 })
  })

  it('ignores rows that are not reserved and payloads that are not JSON', () => {
    expect(describeReservation({ reserved_at: null, payload: '{}' })).toBeUndefined()
    delete process.env.STACKS_QUEUE_RESERVATION_TTL_SEC
    expect(describeReservation({ reserved_at: 10, payload: 'not json' }, 20)?.leaseSec).toBe(3600)
  })

  it('accepts only a positive ttlSeconds as a lease', () => {
    expect(validLease({ ttlSeconds: 90 })).toEqual({ ttlSeconds: 90 })
    expect(validLease({ ttlSeconds: 0 })).toBeUndefined()
    expect(validLease({ ttlSeconds: '30' })).toEqual({ ttlSeconds: 30 })
    expect(validLease(undefined)).toBeUndefined()
    expect(validLease({})).toBeUndefined()
  })
})
