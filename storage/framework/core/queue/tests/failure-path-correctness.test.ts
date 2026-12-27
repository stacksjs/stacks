import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { retryDelaySeconds } from '../src/worker'

// stacksjs/stacks#1957 queue sweep — three correctness fixes on the job/batch
// FAILURE paths. These paths need a live DB + concurrent workers to exercise
// end-to-end, so (like migrate-guarantees-ordering.test.ts) the invariants are
// pinned as source-shape checks that guard against silent reversion.

const src = (rel: string) => readFileSync(resolve(__dirname, '..', 'src', rel), 'utf-8')

describe('queue failure-path correctness (#1957)', () => {
  describe('worker: no silent job loss on failed_jobs persistence error', () => {
    const worker = src('worker.ts')

    it('moveToFailedJobs signals success/failure instead of swallowing', () => {
      expect(worker).toContain('async function moveToFailedJobs(job: any, error: Error, metrics: FailedJobMetrics): Promise<boolean>')
      // both outcomes are reported back to the caller
      expect(worker).toMatch(/\.execute\(\)\s*\n\s*return true/)
      expect(worker).toMatch(/log\.error\('Failed to log failed job:'[^)]*\)\s*\n\s*return false/)
    })

    it('deleteJob only runs once the job is durably persisted', () => {
      // the delete is guarded by the persistence result, not unconditional
      expect(worker).toContain('persisted = await moveToFailedJobs(job, jobError, {')
      expect(worker).toMatch(/if \(persisted\) \{[\s\S]*?await deleteJob\(jobId/)
      // the not-persisted branch keeps the row (no data loss)
      expect(worker).toContain('leaving it in the queue to avoid data loss')
    })

    it('persists the real terminal attempt and runtime metrics', () => {
      expect(worker).toContain('attempts: currentAttempts')
      expect(worker).toContain('maxAttempts,')
      expect(worker).toContain('durationMs: Date.now() - startTime')
      expect(worker).toContain('max_attempts: metrics.maxAttempts')
      expect(worker).toContain('duration_ms: metrics.durationMs')
    })
  })

  describe('worker: retry backoff is clamped to a finite non-negative delay', () => {
    it('rejects NaN / negative backoff values instead of an immediate re-run', () => {
      const previous = process.env.STACKS_QUEUE_RETRY_JITTER
      process.env.STACKS_QUEUE_RETRY_JITTER = '0'
      try {
        expect(retryDelaySeconds({ backoff: [Number.NaN] }, 1, undefined)).toBe(30)
        expect(retryDelaySeconds({ backoff: [-5] }, 1, undefined)).toBe(30)
        expect(retryDelaySeconds({ backoff: ['soon'] as never }, 1, undefined)).toBe(30)
        expect(retryDelaySeconds({ backoff: [10, 60] }, 2, undefined)).toBe(60)
        expect(retryDelaySeconds({ backoff: [10, 60] }, 9, undefined)).toBe(60)
        expect(retryDelaySeconds({ backoff: 5 }, 3, undefined)).toBe(5)
        expect(retryDelaySeconds({}, 1, undefined)).toBe(30)
      }
      finally {
        if (previous === undefined) delete process.env.STACKS_QUEUE_RETRY_JITTER
        else process.env.STACKS_QUEUE_RETRY_JITTER = previous
      }
    })

    it('the SQS path uses the same delay as the database path, declared backoff included', () => {
      const worker = src('worker.ts')
      expect(worker).toContain('retryDelaySeconds(backoffSettings(parsedPayload.options, declared), currentAttempts, jobError)')
      expect(worker).toContain('retryDelaySeconds(backoffSettings(parsedEnvelope?.options, declared), attempts, errObj)')
    })
  })

  describe('batch: recordBatchJobFailure is atomic (no lost-update / double-finalize)', () => {
    const batch = src('batch.ts')
    // isolate the failure function body
    const fnStart = batch.indexOf('export async function recordBatchJobFailure')
    const fnEnd = batch.indexOf('export ', fnStart + 1)
    const fn = batch.slice(fnStart, fnEnd === -1 ? undefined : fnEnd)

    it('decrements/increments counters with atomic SQL, not a read-modify-write', () => {
      expect(fn).toContain('CASE WHEN pending_jobs > 0 THEN pending_jobs - 1 ELSE 0 END')
      expect(fn).toContain('failed_jobs + 1')
      // the old absolute-value write is gone
      expect(fn).not.toContain('pending_jobs: newPending')
    })

    it('finalizes exactly once via a finished_at IS NULL guard', () => {
      // `.whereNull(...)`, not `.where(col, 'is', null)`. The latter binds the
      // null as a parameter and emits `finished_at is $n`, which Postgres
      // rejects outright (42601) — so the guard that makes this atomic did not
      // survive the trip to a Postgres server at all (stacksjs/stacks#2215).
      expect(fn).toContain(`.whereNull('finished_at')`)
      expect(fn).not.toContain(`'is', null`)
      expect(fn).toContain('updatedRowCount(finalizeResult)')
    })

    it('fires persistent (#1883) handlers on the failure-terminated path too', () => {
      expect(fn).toContain('firePersistentHandler')
    })
  })
})
