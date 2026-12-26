import { afterEach, describe, expect, test } from 'bun:test'
import { createLruCache } from '@stacksjs/cache'
import { MemoryQueue } from '../src/drivers/memory'
import { backoffSeconds } from '../src/drivers/redis'
import {
  cancelJob,
  clampProgressPercent,
  clearJobState,
  getJobProgress,
  isJobCancelled,
  setJobProgress,
} from '../src/job-progress'
import {
  FailOnException,
  JobPermanentFailError,
  JobReleasedError,
  RateLimited,
  resetMiddlewareStores,
  runJobMiddleware,
  Skip,
  ThrottlesExceptions,
  WithoutOverlapping,
} from '../src/middleware'
import { fake, getFakeQueue, restore } from '../src/testing'
import { claimFromEnvelope, uniqueLockClaim } from '../src/unique-lock'
import { applyRetryJitter } from '../src/worker'

describe('@stacksjs/queue hardening edge cases', () => {
  afterEach(() => {
    resetMiddlewareStores()
    restore()
  })

  test('applyRetryJitter and backoffSeconds handle 0, negative, NaN, Infinity, huge values, and bad random() safely', () => {
    expect(applyRetryJitter(0, 0.5, () => 0.9)).toBe(0)
    expect(applyRetryJitter(-10, 0.5, () => 0.9)).toBe(-10)
    expect(applyRetryJitter(Number.NaN, 0.5)).toBeNaN()
    expect(applyRetryJitter(Number.POSITIVE_INFINITY, 0.5)).toBe(Number.POSITIVE_INFINITY)
    expect(applyRetryJitter(30, Number.NaN)).toBe(30)
    expect(applyRetryJitter(30, Number.POSITIVE_INFINITY)).toBe(30)
    expect(applyRetryJitter(30, -0.5)).toBe(30)
    expect(applyRetryJitter(30, 0.2, () => Number.NaN)).toBe(30)
    expect(applyRetryJitter(30, 0.2, () => 999)).toBe(36) // clamped to 1.0 -> 30 + 30*0.2
    expect(applyRetryJitter(30, 0.2, () => -5)).toBe(30) // clamped to 0.0 -> 30
    // Huge delay that would overflow delay + delay * ratio to Infinity falls back to delaySeconds
    expect(Number.isFinite(applyRetryJitter(1e308, 0.5, () => 1))).toBe(true)

    expect(backoffSeconds(0)).toBe(0)
    expect(backoffSeconds(15)).toBe(15)
    expect(backoffSeconds(-5)).toBe(1)
    expect(backoffSeconds(Number.NaN)).toBe(1)
    expect(backoffSeconds(Number.POSITIVE_INFINITY)).toBe(1)
    expect(backoffSeconds('not-a-number')).toBe(1)
  })

  test('MemoryQueue peek() matches pop() ordering across delayed items, handles non-finite delay/pruneFailed, capacity, and DLQ/retry fidelity', () => {
    const q = new MemoryQueue('work', { isolated: true, maxSize: 3 })

    // Delayed job pushed BEFORE immediate job -> when both are due, immediate job has earlier availableAt
    const delayed = q.push({ name: 'delayed' }, { delay: 10 })
    const immediate = q.push({ name: 'immediate' })
    const future = Date.now() + 60_000

    const peeked = q.peek('work', future)
    const popped = q.pop('work', future)
    expect(peeked?.id).toBe(immediate.id)
    expect(popped?.id).toBe(immediate.id)
    expect(popped?.attempts).toBe(1)
    expect(q.reservedSize('work')).toBe(1)

    // Non-finite delay does not make item permanently unavailable
    const infDelay = q.push({ name: 'inf' }, { delay: Number.POSITIVE_INFINITY })
    expect(Number.isFinite(infDelay.availableAt)).toBe(true)

    // Capacity exceeded throws cleanly
    expect(() => q.push({ name: 'overflow' })).toThrow(/capacity exceeded/)

    // Fail preserves payload fidelity; pruneFailed(NaN) does NOT wipe failed jobs
    const failed = q.fail(popped!.id, new Error('handler-crashed'))
    expect(failed).not.toBeNull()
    expect(JSON.parse(failed!.payload)).toEqual({ name: 'immediate' })
    expect(failed!.exception).toContain('handler-crashed')

    expect(q.pruneFailed(Number.NaN)).toBe(0)
    expect(q.failedJobs('work')).toHaveLength(1)

    // Retry restores exact payload and removes from failed list
    const retried = q.retry(failed!.uuid)
    expect(retried).not.toBeNull()
    expect(JSON.parse(retried!.payload)).toEqual({ name: 'immediate' })
    expect(q.failedJobs('work')).toHaveLength(0)

    // Ack removes item cleanly
    expect(q.ack(delayed.id)).toBe(true)
    expect(q.ack(delayed.id)).toBe(false)
  })

  test('job middleware enforces WithoutOverlapping release-on-failure, RateLimited/ThrottlesExceptions NaN guards, Skip, and FailOnException', async () => {
    const lockStore = createLruCache({ maxKeys: 50 })

    // WithoutOverlapping releases lock even when handler throws, allowing immediate re-run
    const overlapMw = WithoutOverlapping('order:42', { store: lockStore, expireAfter: Number.NaN })
    await expect(runJobMiddleware([overlapMw], { jobName: 'OrderJob', payload: {} }, () => {
      throw new Error('transient-db-error')
    })).rejects.toThrow('transient-db-error')

    let ranAfterFail = false
    const okRun = await runJobMiddleware([overlapMw], { jobName: 'OrderJob', payload: {} }, () => {
      ranAfterFail = true
    })
    expect(okRun.executed).toBe(true)
    expect(ranAfterFail).toBe(true)

    // Concurrent overlap releases or skips when dontRelease is set
    let releaseHolder!: () => void
    const holderGate = new Promise<void>(r => { releaseHolder = r })
    const first = runJobMiddleware([WithoutOverlapping('shared', { store: lockStore })], { jobName: 'J', payload: {} }, async () => {
      await holderGate
    })
    await Bun.sleep(5)
    await expect(runJobMiddleware([WithoutOverlapping('shared', { store: lockStore, releaseAfter: 5 })], { jobName: 'J', payload: {} }, () => {}))
      .rejects.toThrow(JobReleasedError)
    const skipped = await runJobMiddleware([WithoutOverlapping('shared', { store: lockStore, dontRelease: true })], { jobName: 'J', payload: {} }, () => {})
    expect(skipped.skipped).toBe(true)
    expect(skipped.executed).toBe(false)
    releaseHolder()
    await first

    // A job that takes longer than the lock keeps it until it is done
    const slow = runJobMiddleware([WithoutOverlapping('slow', { store: lockStore, expireAfter: 0.3 })], { jobName: 'J', payload: {} }, () => Bun.sleep(700))
    await Bun.sleep(550)
    const beside = await runJobMiddleware([WithoutOverlapping('slow', { store: lockStore, dontRelease: true })], { jobName: 'J', payload: {} }, () => {})
    expect(beside.skipped).toBe(true)
    await slow
    const after = await runJobMiddleware([WithoutOverlapping('slow', { store: lockStore, dontRelease: true })], { jobName: 'J', payload: {} }, () => {})
    expect(after.executed).toBe(true)

    // RateLimited with NaN maxAttempts clamps to 1 (never bypasses limit)
    const rateMw = RateLimited('api-bucket', { maxAttempts: Number.NaN, decaySeconds: Number.NaN })
    expect((await runJobMiddleware([rateMw], { jobName: 'ApiJob', payload: {} }, () => {})).executed).toBe(true)
    await expect(runJobMiddleware([rateMw], { jobName: 'ApiJob', payload: {} }, () => {}))
      .rejects.toThrow(JobReleasedError)

    // ThrottlesExceptions with NaN maxAttempts clamps to 1 and respects `when` filter
    const throttleMw = ThrottlesExceptions(Number.NaN, Number.NaN, {
      by: 'stripe',
      when: err => err instanceof Error && err.message.includes('rate'),
    })
    await expect(runJobMiddleware([throttleMw], { jobName: 'Pay', payload: {} }, () => {
      throw new Error('rate limit')
    })).rejects.toThrow(JobReleasedError)

    // Unmatched exception rethrows directly without throttling
    const throttleFilter = ThrottlesExceptions(2, 60, {
      by: 'other',
      when: err => err instanceof TypeError,
    })
    await expect(runJobMiddleware([throttleFilter], { jobName: 'Pay', payload: {} }, () => {
      throw new RangeError('not-type-error')
    })).rejects.toThrow(RangeError)

    // FailOnException matches subclass and predicate -> throws JobPermanentFailError
    await expect(runJobMiddleware([FailOnException(RangeError)], { jobName: 'FailJob', payload: {} }, () => {
      throw new RangeError('fatal')
    })).rejects.toThrow(JobPermanentFailError)
    await expect(runJobMiddleware([FailOnException(err => String(err).includes('fatal'))], { jobName: 'FailJob', payload: {} }, () => {
      throw new Error('fatal bug')
    })).rejects.toThrow(JobPermanentFailError)

    // Skip.when and Skip.unless with async predicates
    const s1 = await runJobMiddleware([Skip.when(async () => true)], { jobName: 'S', payload: {} }, () => { throw new Error('must not run') })
    expect(s1.skipped).toBe(true)
    const s2 = await runJobMiddleware([Skip.unless(async () => false)], { jobName: 'S', payload: {} }, () => { throw new Error('must not run') })
    expect(s2.skipped).toBe(true)

    await lockStore.close()
  })

  test('uniqueLockClaim differentiates Date payloads, stays key-order independent, and validates TTL & envelope claims', () => {
    const c1 = uniqueLockClaim('ReportJob', { at: new Date('2026-01-01T00:00:00.000Z'), a: 1, b: 2 }, true)
    const c2 = uniqueLockClaim('ReportJob', { b: 2, a: 1, at: new Date('2026-01-01T00:00:00.000Z') }, true)
    const c3 = uniqueLockClaim('ReportJob', { at: new Date('2026-12-31T00:00:00.000Z'), a: 1, b: 2 }, true)

    expect(c1.key).toBe(c2.key)
    expect(c1.key).not.toBe(c3.key)
    expect(c1.until).toBe('processed')

    expect(() => uniqueLockClaim('Job', {}, { for: 0 })).toThrow(RangeError)
    expect(() => uniqueLockClaim('Job', {}, { for: -5 })).toThrow(RangeError)
    expect(() => uniqueLockClaim('Job', {}, { for: Number.NaN })).toThrow(RangeError)
    expect(() => uniqueLockClaim('Job', {}, { for: Number.POSITIVE_INFINITY })).toThrow(RangeError)

    expect(claimFromEnvelope({ _uniqueLock: c1 })).toEqual(c1)
    expect(claimFromEnvelope({ _uniqueLock: { key: 'x', until: 'bogus', ttl: 10 } })).toBeUndefined()
    expect(claimFromEnvelope(null)).toBeUndefined()
  })

  test('job progress clamping and cancellation lifecycle, plus FakeQueue state isolation and reset', async () => {
    expect(clampProgressPercent(1)).toBe(1) // NOT 100!
    expect(clampProgressPercent(-5)).toBe(0)
    expect(clampProgressPercent(150)).toBe(100)
    expect(clampProgressPercent(Number.NaN)).toBe(0)
    expect(clampProgressPercent(Number.POSITIVE_INFINITY)).toBe(0)

    const jobId = `hardening-job-${Date.now()}`
    await setJobProgress(jobId, 42.5, 'halfway')
    expect((await getJobProgress(jobId))?.percent).toBe(42.5)
    expect(await isJobCancelled(jobId)).toBe(false)
    await cancelJob(jobId)
    expect(await isJobCancelled(jobId)).toBe(true)
    await clearJobState(jobId)
    expect(await getJobProgress(jobId)).toBeNull()
    expect(await isJobCancelled(jobId)).toBe(false)

    // FakeQueue isolation & reset
    const fq = fake()
    fq.dispatch('SendInvoice', { id: 1 }, { queue: 'billing' })
    fq.push('DelayedInvoice', { id: 2 }, { queue: 'billing', delay: 30 })
    fq.assertDispatched('SendInvoice')
    fq.assertPushedOn('billing', 'DelayedInvoice')
    fq.assertPushedWithDelay('DelayedInvoice', 30)
    restore()
    expect(getFakeQueue()).toBeNull()
  })
})
