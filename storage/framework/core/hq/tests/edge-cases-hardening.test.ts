import { describe, expect, it } from 'bun:test'
import { createHqClient } from '../src/client'
import { confirmationCode, confirmationMatches } from '../src/confirm'
import { connectPath, connectReturn, withConnectReturn } from '../src/connect-return'
import {
  anchoredPeriod,
  daysBetween,
  isAnchoredPeriod,
  isDayPeriod,
  nextPeriodStart,
} from '../src/period'
import {
  enforceQuota,
  evaluate,
  graceCeiling,
  HARD_REQUEST,
  HARD_SEND,
  OVERAGE,
  QuotaExceededError,
  quotaExceededResponse,
  SOFT_INGEST,
} from '../src/policy'
import { formatUsageHeader, parseUsageHeader, USAGE_HEADER } from '../src/usage-header'

describe('@stacksjs/hq Round 2 hardening', () => {
  it('hardens usage header formatting and parsing against NaN, Infinity, invalid states, oversized headers, and unsafe upgrade URLs', () => {
    expect(formatUsageHeader({ meter: 'requests', used: -5, limit: Number.POSITIVE_INFINITY, state: 'ok', upgradeUrl: null }))
      .toBe('requests;0;unlimited;ok')
    expect(formatUsageHeader({ meter: 'requests', used: Number.NaN, limit: Number.NaN, state: 'warn', upgradeUrl: null }))
      .toBe('requests;0;0;warn')

    expect(() => formatUsageHeader({ meter: 'bad meter!', used: 1, limit: 10, state: 'ok', upgradeUrl: null })).toThrow(TypeError)
    expect(() => formatUsageHeader({ meter: 'requests', used: 1, limit: 10, state: 'invalid' as 'ok', upgradeUrl: null })).toThrow(TypeError)

    // parseUsageHeader rejects oversized, malformed percent-encoding, and strips non-HTTP/CRLF upgrade URLs
    expect(parseUsageHeader('a'.repeat(2049))).toBeNull()
    expect(parseUsageHeader('requests;10;100;ok;upgrade=%E0%A4%A')).toBeNull()
    expect(parseUsageHeader('requests;10;100;ok;upgrade=javascript%3Aalert(1)')).toEqual({
      meter: 'requests',
      used: 10,
      limit: 100,
      state: 'ok',
      upgradeUrl: null,
    })
    expect(parseUsageHeader('requests;10;100;ok;upgrade=https%3A%2F%2Fhq.example%0D%0AX-Evil%3A1')).toEqual({
      meter: 'requests',
      used: 10,
      limit: 100,
      state: 'ok',
      upgradeUrl: null,
    })
  })

  it('rejects impossible Gregorian dates in isDayPeriod/isAnchoredPeriod and handles anchor clamping and reversed ranges', () => {
    expect(isDayPeriod('2024-02-29')).toBe(true)
    expect(isDayPeriod('2026-02-29')).toBe(false)
    expect(isDayPeriod('2026-02-31')).toBe(false)
    expect(isDayPeriod('2026-04-31')).toBe(false)

    expect(isAnchoredPeriod('2024-02@29')).toBe(true)
    expect(isAnchoredPeriod('2026-02@29')).toBe(false)
    expect(isAnchoredPeriod('2026-02@31')).toBe(false)
    expect(isAnchoredPeriod('2026-04@31')).toBe(false)

    // Anchor day 31 clamps to month's last day on Feb/Apr
    expect(anchoredPeriod('2026-03-15T00:00:00Z', 31)).toBe('2026-02@28')
    expect(anchoredPeriod('2026-02-28T00:00:00Z', 31)).toBe('2026-02@28')
    expect(nextPeriodStart({ anchorDay: 31 }, new Date('2026-01-31T12:00:00Z'))?.toISOString()).toBe('2026-02-28T00:00:00.000Z')
    expect(nextPeriodStart({ anchorDay: 31 }, new Date('2026-03-31T12:00:00Z'))?.toISOString()).toBe('2026-04-30T00:00:00.000Z')

    // Reversed date range returns empty array; invalid dates throw RangeError
    expect(daysBetween('2026-06-10', '2026-06-05')).toEqual([])
    expect(() => anchoredPeriod('not-a-date', 15)).toThrow(RangeError)
    expect(() => anchoredPeriod('2026-06-01', 32)).toThrow(RangeError)
  })

  it('prevents open redirects in connect-return and verifies confirmationCode alphabet and constant-time matching', async () => {
    const validCode = 'aB3dE5fG7hJ9kM2nP4qR'
    expect(connectPath(validCode)).toBe(`/cli/connect?code=${validCode}`)
    expect(connectReturn(`/cli/connect?code=${validCode}`)).toBe(`/cli/connect?code=${validCode}`)
    expect(withConnectReturn('/login', validCode)).toBe(`/login?next=${encodeURIComponent(`/cli/connect?code=${validCode}`)}`)
    expect(withConnectReturn('/login', 'too-short')).toBe('/login')

    for (const malicious of [
      '',
      '//evil.example/cli/connect?code=' + validCode,
      'https://evil.example/cli/connect?code=' + validCode,
      `/cli/connect?code=${validCode}&extra=1`,
      `/cli/connect?code=${validCode}#frag`,
      `/cli/connect?code=${'a'.repeat(129)}`,
      'javascript:alert(1)',
    ]) {
      expect(connectReturn(malicious)).toBe('')
    }

    // Confirmation code uses unambiguous alphabet (no 0/O/1/I/L)
    const confirm = await confirmationCode(validCode)
    expect(confirm).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{3}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{3}$/)
    expect(await confirmationMatches(validCode, confirm.toLowerCase().replace('-', ' '))).toBe(true)
    expect(await confirmationMatches(validCode, 'XXX-YYY')).toBe(false)
    expect(await confirmationMatches(validCode, null)).toBe(false)
  })

  it('evaluates soft-ingest, hard-send, hard-request, and overage quota policies and builds 429 responses', async () => {
    // 120% of 500 = 600 exact integer arithmetic
    expect(graceCeiling(500, HARD_SEND)).toBe(600)
    expect(graceCeiling(500, HARD_REQUEST)).toBe(500)
    expect(graceCeiling(null, HARD_SEND)).toBeNull()

    // hard-send allows up to 600 (grace), refuses 601
    expect(evaluate(600, 500, HARD_SEND)).toMatchObject({ state: 'over', allowed: true, overage: 100 })
    expect(evaluate(601, 500, HARD_SEND)).toMatchObject({ state: 'over', allowed: false, overage: 101 })
    expect(() => enforceQuota('emails', 601, 500, { policy: HARD_SEND })).toThrow(QuotaExceededError)

    // hard-request refuses 501 immediately
    expect(evaluate(500, 500, HARD_REQUEST)).toMatchObject({ state: 'over', allowed: true })
    expect(evaluate(501, 500, HARD_REQUEST)).toMatchObject({ state: 'over', allowed: false })

    // soft-ingest samples every 10th unit past ceiling
    expect(evaluate(601, 500, SOFT_INGEST, 1)).toMatchObject({ state: 'sampled', allowed: false })
    expect(evaluate(610, 500, SOFT_INGEST, 10)).toMatchObject({ state: 'sampled', allowed: true })

    // overage never refuses and reports overage count
    expect(evaluate(1250, 1000, OVERAGE)).toMatchObject({ state: 'over', allowed: true, overage: 250 })

    // 429 response includes Retry-After and X-HQ-Usage headers
    const err = new QuotaExceededError({ meter: 'requests', used: 1001, limit: 1000, upgradeUrl: 'https://hq.example/upgrade' })
    const res = quotaExceededResponse(err, { period: 'day', now: new Date('2026-06-01T23:59:00Z') })
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('60')
    expect(parseUsageHeader(res.headers.get(USAGE_HEADER))).toEqual({
      meter: 'requests',
      used: 1001,
      limit: 1000,
      state: 'over',
      upgradeUrl: 'https://hq.example/upgrade',
    })
  })

  it('HQ client never throws on misconfiguration, 401/500, bad JSON, or network errors and never leaks readKey', async () => {
    const secretKey = 'rk_live_super_secret_token_999'
    const unconfigured = createHqClient({ services: {} })
    expect(await unconfigured.uptime.monitors()).toMatchObject({ ok: false, unavailable: true, reason: 'not_configured' })

    const makeClient = (fetcher: (url: string, init?: RequestInit) => Promise<Response>) => createHqClient({
      services: { statushq: { url: 'https://statushq.example', readKey: secretKey } },
      fetch: fetcher,
    })

    const unauth = await makeClient(async () => new Response(`bad key ${secretKey}`, { status: 401 })).uptime.monitors()
    expect(unauth).toMatchObject({ ok: false, unavailable: true, reason: 'unauthorized', status: 401 })
    if (!unauth.ok) expect(unauth.message).not.toContain(secretKey)

    const http500 = await makeClient(async () => new Response('down', { status: 500 })).uptime.monitors()
    expect(http500).toMatchObject({ ok: false, unavailable: true, reason: 'http', status: 500 })

    const badJson = await makeClient(async () => new Response('not-json', { status: 200 })).uptime.monitors()
    expect(badJson).toMatchObject({ ok: false, unavailable: true, reason: 'bad_response' })

    const networkErr = await makeClient(async () => { throw new Error('ECONNRESET') }).uptime.monitors()
    expect(networkErr).toMatchObject({ ok: false, unavailable: true, reason: 'network' })
  })
})
