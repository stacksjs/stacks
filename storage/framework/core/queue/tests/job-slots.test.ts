import { describe, expect, test } from 'bun:test'
import { payloadForRetry } from '../src/delivery'
import { JobSlots, rotate } from '../src/job-slots'

describe('worker slots', () => {
  test('a slot is free again as soon as its own job is done', async () => {
    const slots = new JobSlots(2, () => {})
    const slow = Promise.withResolvers<void>()
    const quick = Promise.withResolvers<void>()
    slots.start(() => slow.promise)
    slots.start(() => quick.promise)
    expect(slots.free).toBe(0)
    quick.resolve()
    await slots.idle(60_000)
    expect(slots.free).toBe(1)

    let drained = false
    const draining = slots.drain().then(() => { drained = true })
    await Bun.sleep(5)
    expect(drained).toBe(false)
    slow.resolve()
    await draining
    expect(slots.free).toBe(2)
  })

  test('a job that throws reports it and gives its slot back', async () => {
    const errors: unknown[] = []
    const slots = new JobSlots(1, error => errors.push(error))
    slots.start(async () => { throw new Error('boom') })
    await slots.drain()
    expect(errors).toHaveLength(1)
    expect(slots.free).toBe(1)
  })

  test('queues take turns', () => {
    expect(rotate(['a', 'b', 'c'], 0).map(entry => entry.queue)).toEqual(['a', 'b', 'c'])
    const [first] = rotate(['a', 'b', 'c'], 0)
    expect(rotate(['a', 'b', 'c'], first!.next).map(entry => entry.queue)).toEqual(['b', 'c', 'a'])
    expect(rotate(['a', 'b'], 2).map(entry => entry.queue)).toEqual(['a', 'b'])
    expect(rotate([], 3)).toEqual([])
  })
})

test('a retried payload drops what its last claim stamped on it', () => {
  const stored = JSON.stringify({ jobName: 'A', _queueProcessOwner: { pid: 1 }, _queueLeaseSec: 9, _queueReleases: 4 })
  expect(JSON.parse(payloadForRetry(stored, true))).toEqual({ jobName: 'A', _retriedFromFailed: true })
  expect(JSON.parse(payloadForRetry(stored, false))).toEqual({ jobName: 'A' })
  expect(payloadForRetry('not json', true)).toBe('not json')
})
