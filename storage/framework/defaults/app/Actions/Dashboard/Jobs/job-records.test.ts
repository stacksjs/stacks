import { describe, expect, it } from 'bun:test'
import { retryFailedRecords } from '../Queue/QueueRetryFailedAction'
import {
  matchesJobSearch,
  normalizeActiveJob,
  normalizeFailedJob,
  parseJobReference,
} from './job-records'

function record(values: Record<string, unknown>) {
  return {
    get(key: string) {
      return values[key]
    },
  }
}

describe('dashboard job records', () => {
  it('normalizes an active job with recorded queue state', () => {
    expect(normalizeActiveJob(record({
      id: 7,
      queue: 'emails',
      payload: JSON.stringify({ jobName: 'SendWelcomeEmail', payload: { userId: 4 }, options: { tries: 2 } }),
      attempts: 1,
      available_at: 1785000000,
      reserved_at: null,
      created_at: '2026-07-29 12:00:00',
      updated_at: null,
    }))).toMatchObject({
      id: 'job-7',
      recordId: '7',
      source: 'job',
      name: 'SendWelcomeEmail',
      queue: 'emails',
      connection: null,
      status: 'queued',
      attempts: 1,
      maxAttempts: 2,
      duration: null,
      runtime: null,
    })
  })

  it('derives processing state from the native reservation timestamp', () => {
    const job = normalizeActiveJob(record({
      id: 8,
      queue: 'default',
      payload: 'legacy payload',
      attempts: 1,
      available_at: 1785000000,
      reserved_at: 1785000010,
      created_at: '2026-07-29 12:00:00',
      updated_at: null,
    }))

    expect(job.status).toBe('processing')
    expect(job.reserved_at).toBe('2026-07-25T17:20:10.000Z')
    expect(job.maxAttempts).toBeNull()
  })

  it('normalizes persisted failure metrics without inventing diagnostics', () => {
    expect(normalizeFailedJob(record({
      id: 3,
      connection: 'database',
      queue: 'default',
      payload: '{"displayName":"SyncSearchIndex"}',
      exception: 'Search service unavailable',
      attempts: 2,
      max_attempts: 2,
      duration_ms: 184,
      failed_at: '2026-07-29 12:05:00',
      created_at: '2026-07-29 12:00:00',
      updated_at: null,
    }))).toMatchObject({
      id: 'failed-3',
      recordId: '3',
      source: 'failed',
      name: 'SyncSearchIndex',
      connection: 'database',
      status: 'failed',
      attempts: 2,
      maxAttempts: 2,
      duration: '184ms',
      runtime: 184,
      error: 'Search service unavailable',
      finished_at: '2026-07-29T12:05:00.000Z',
    })
  })

  it('keeps unavailable metrics null for legacy failed rows', () => {
    const job = normalizeFailedJob(record({
      id: 4,
      connection: 'database',
      queue: 'default',
      payload: '{"displayName":"LegacyJob"}',
      exception: 'Legacy failure',
      attempts: null,
      max_attempts: null,
      duration_ms: null,
      failed_at: null,
      created_at: '2026-07-29 12:00:00',
      updated_at: null,
    }))

    expect(job.attempts).toBeNull()
    expect(job.maxAttempts).toBeNull()
    expect(job.duration).toBeNull()
    expect(job.finished_at).toBeUndefined()
  })

  it('parses typed and legacy job references', () => {
    expect(parseJobReference('failed-42')).toEqual({ source: 'failed', id: '42' })
    expect(parseJobReference('job-9')).toEqual({ source: 'job', id: '9' })
    expect(parseJobReference('12')).toEqual({ source: null, id: '12' })
  })

  it('searches job identifiers, metadata, errors, and payload values', () => {
    const job = normalizeFailedJob(record({
      id: 15,
      connection: 'database',
      queue: 'emails',
      payload: '{"displayName":"SendWelcomeEmail","recipient":"operator@example.com"}',
      exception: 'SMTP connection refused',
      attempts: null,
      max_attempts: null,
      duration_ms: null,
      failed_at: '2026-07-29 12:05:00',
      created_at: '2026-07-29 12:00:00',
      updated_at: null,
    }))

    expect(matchesJobSearch(job, 'failed-15')).toBe(true)
    expect(matchesJobSearch(job, '15')).toBe(true)
    expect(matchesJobSearch(job, 'EMAILS')).toBe(true)
    expect(matchesJobSearch(job, 'connection refused')).toBe(true)
    expect(matchesJobSearch(job, 'operator@example.com')).toBe(true)
    expect(matchesJobSearch(job, 'missing')).toBe(false)
  })

  it('rejects corrupted persisted queue fields', () => {
    const values: Record<string, unknown> = {
      id: 4,
      queue: 'emails',
      payload: '{"jobName":"SendWelcomeEmail","options":{"tries":3}}',
      attempts: 1,
      available_at: 1785000000,
      reserved_at: null,
      created_at: '2026-07-29 12:00:00',
      updated_at: null,
    }
    const job = record(values)

    expect(normalizeActiveJob(job).maxAttempts).toBe(3)
    values.attempts = 'unknown'
    expect(() => normalizeActiveJob(job)).toThrow('Job.attempts must be an integer')
    values.attempts = 1
    values.payload = '{"jobName":"SendWelcomeEmail","options":{"tries":0}}'
    expect(() => normalizeActiveJob(job)).toThrow('options.tries must be a positive integer')
  })
})

it('does not resolve malformed job references to other jobs during retry or inspection', () => {
  for (const invalid of ['failed-1e3', '0x10', 'job-3.5', 'failed-9007199254740993', '0', 'failed-']) {
    expect(parseJobReference(invalid).id).toBe('')
  }
})

it('counts confirmed retries and keeps going after a concurrent retry claims a job', async () => {
  const retried: number[] = []
  const count = await retryFailedRecords([{ id: 1 }, { id: '2' }, { id: 3 }], async (id) => {
    if (id === 2)
      throw new Error('Failed job 2 not found')
    retried.push(id)
  })
  expect(retried).toEqual([1, 3])
  expect(count).toBe(2)
  await expect(retryFailedRecords([{ id: 4 }], async () => {
    throw new Error('Table not found')
  })).rejects.toThrow('Table not found')
})

it('reads queue epoch seconds returned as strings and treats a zero reservation as waiting', () => {
  const row = {
    id: 19, queue: 'reports', attempts: 0, payload: '{}', available_at: '1785000000',
    created_at: '2026-07-25 17:20:00', reserved_at: '0',
  }
  const waiting = normalizeActiveJob(record(row))
  expect(waiting.status).toBe('queued')
  expect(waiting.available_at).toBe('2026-07-25T17:20:00.000Z')
  expect(waiting.started_at).toBeUndefined()
  expect(normalizeActiveJob(record({ ...row, reserved_at: '1785000010' })).started_at).toBe('2026-07-25T17:20:10.000Z')
})

it('retains explicit database time zone offsets on failure history', () => {
  const failed = normalizeFailedJob(record({
    id: 8, queue: 'default', payload: '{}', connection: 'database', exception: 'Timeout',
    failed_at: '2026-07-25 20:21:00+03:00', created_at: '2026-07-25 17:20:00+00', updated_at: '2026-07-25 10:21:00-07',
  }))
  expect(failed.created_at).toBe('2026-07-25T17:20:00.000Z')
  expect(failed.updated_at).toBe('2026-07-25T17:21:00.000Z')
  expect(failed.finished_at).toBe('2026-07-25T17:21:00.000Z')
})
