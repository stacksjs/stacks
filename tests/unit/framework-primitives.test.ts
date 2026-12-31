import { describe, expect, test } from 'bun:test'
import { isDatabaseError } from '../../storage/framework/core/database/src/errors'
import { toSqlEpochMs, toSqlIso } from '../../storage/framework/core/database/src/sql-helpers'
import { isDefinitiveStripeError } from '../../storage/framework/core/payments/src/connect/refund'
import { classifyPushFailure } from '../../storage/framework/core/push/src/index'
import { isLoopbackHostname, parseSafeOrigin } from '../../storage/framework/core/security/src/outbound'
import FailedJob from '../../storage/framework/defaults/app/Models/FailedJob'
import Job from '../../storage/framework/defaults/app/Models/Job'

describe('framework upstream utility primitives', () => {
  test('Job and FailedJob default models declare queue indexes and timestamp failed_at', () => {
    expect((Job as any).indexes).toEqual(expect.arrayContaining([
      expect.objectContaining({ columns: ['queue', 'reserved_at', 'available_at'] }),
    ]))
    expect((FailedJob as any).indexes).toEqual(expect.arrayContaining([
      expect.objectContaining({ columns: ['queue', 'created_at'] }),
    ]))
    expect((FailedJob as any).attributes.failed_at.type).toBe('timestamp')
  })

  test('isLoopbackHostname and parseSafeOrigin enforce https or explicit loopback http', () => {
    expect(isLoopbackHostname('localhost')).toBe(true)
    expect(isLoopbackHostname('127.0.0.1')).toBe(true)
    expect(isLoopbackHostname('[::1]')).toBe(true)
    expect(isLoopbackHostname('app.localhost')).toBe(true)
    expect(isLoopbackHostname('example.com')).toBe(false)

    expect(parseSafeOrigin('https://hq.training')?.origin).toBe('https://hq.training')
    expect(parseSafeOrigin('http://hq.training')).toBeNull()
    expect(parseSafeOrigin('http://localhost:3000', { allowLoopbackHttp: true })?.origin).toBe('http://localhost:3000')
    expect(parseSafeOrigin('http://localhost:3000')).toBeNull()
    expect(parseSafeOrigin('https://user:pass@hq.training')).toBeNull()
    expect(parseSafeOrigin('https://hq.training/path', { requireRootPath: true })).toBeNull()
    expect(parseSafeOrigin('https://hq.training/', { requireRootPath: true })?.origin).toBe('https://hq.training')
  })

  test('toSqlIso, toSqlEpochMs, and isDatabaseError normalize cross-dialect values', () => {
    expect(toSqlIso('2026-10-12 08:30:00')).toBe('2026-10-12T08:30:00.000Z')
    expect(toSqlIso(new Date('2026-10-12T08:30:00Z'))).toBe('2026-10-12T08:30:00.000Z')
    expect(toSqlIso('2026-10-12')).toBeNull()
    expect(toSqlIso('2026-10-12', { allowDateOnly: true })).toBe('2026-10-12T00:00:00.000Z')
    expect(toSqlEpochMs('2026-10-12 08:30:00')).toBe(Date.parse('2026-10-12T08:30:00.000Z'))

    expect(isDatabaseError({ code: '23505', message: 'duplicate key value' }, 'UNIQUE_VIOLATION')).toBe(true)
    expect(isDatabaseError({ code: '40P01', message: 'deadlock detected' }, 'DEADLOCK')).toBe(true)
    expect(isDatabaseError({ code: '23505' }, 'DEADLOCK')).toBe(false)
  })

  test('isDefinitiveStripeError distinguishes permanent rejections from transient errors', () => {
    expect(isDefinitiveStripeError({ type: 'StripeInvalidRequestError' })).toBe(true)
    expect(isDefinitiveStripeError({ type: 'StripeCardError' })).toBe(true)
    expect(isDefinitiveStripeError({ definitive: true })).toBe(true)
    expect(isDefinitiveStripeError({ type: 'StripeAPIError' })).toBe(false)
    expect(isDefinitiveStripeError({ type: 'StripeConnectionError' })).toBe(false)
  })

  test('classifyPushFailure maps provider failures cleanly', () => {
    expect(classifyPushFailure('apns', { status: 410, reason: 'Unregistered' })).toMatchObject({ kind: 'dead_token', retryable: false })
    expect(classifyPushFailure('apns', { status: 400, reason: 'DeviceTokenNotForTopic' })).toMatchObject({ kind: 'topic_mismatch', retryable: false })
    expect(classifyPushFailure('apns', { status: 403, reason: 'InvalidProviderToken' })).toMatchObject({ kind: 'credential_refused', retryable: false })
    expect(classifyPushFailure('fcm', { status: 404, code: 'UNREGISTERED' })).toMatchObject({ kind: 'dead_token', retryable: false })
    expect(classifyPushFailure('expo', { code: 'MessageRateExceeded' })).toMatchObject({ kind: 'rate_limited', retryable: true })
    expect(classifyPushFailure('apns', { status: 503, reason: 'ServiceUnavailable' })).toMatchObject({ kind: 'transient', retryable: true })
  })
})
