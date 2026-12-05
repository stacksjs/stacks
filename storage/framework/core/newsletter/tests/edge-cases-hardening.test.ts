import { describe, expect, test } from 'bun:test'
import { parseMailgunWebhook, parseSendGridEvents } from '../src/bounces'
import { allocateCampaignRecipients, assignCampaignVariant, campaignVariantsFromRow, shouldRunScheduledCampaign } from '../src/campaigns'
import { allocateDeliveryVariant, assertUsageAvailable, classifyDeliveryFailure, deliveryIdempotencyKey } from '../src/delivery'
import { buildUnsubscribeHeaders } from '../src/headers'
import { evaluateAttributePredicate, matchesSegment, normalizeSegmentFilter, parseSegmentDefinition } from '../src/segments'
import { emailAddress, normalizeEmail, sendConfirmationEmail, signConfirmationToken, verifyConfirmationToken } from '../src/subscriptions'
import { syncDecision } from '../src/sync'

const TEST_SECRET = 'newsletter-hardening-secret-32b!!'

describe('@stacksjs/newsletter hardening — email normalization & subscriber dedup', () => {
  test('emailAddress rejects malformed domains, control chars, CRLF, and >254-char addresses', () => {
    expect(emailAddress('  Alice+News@Example.COM  ')).toBe('alice+news@example.com')
    expect(normalizeEmail('  MIXED@Case.Org\t')).toBe('mixed@case.org')

    const invalid = [
      '',
      '   ',
      'user@..com',
      'user@.example.com',
      'user@example.com.',
      'user@example..com',
      'user\r\n@example.com',
      'user@example.com\nBcc: evil@x.com',
      '<b>@example.com',
      `"quoted"@example.com`,
      `${'a'.repeat(245)}@example.com`, // > 254 chars
      null,
      123,
    ]
    for (const addr of invalid)
      expect(emailAddress(addr)).toBeNull()
  })

  test('syncDecision suppresses complained as well as bounced and unsubscribed contacts', () => {
    const base = { duplicate: false, suppressed: false, listStatus: null as string | null }
    expect(syncDecision('user@example.com', { ...base, listStatus: 'complained' })).toBe('skip-suppressed')
    expect(syncDecision('user@example.com', { ...base, listStatus: 'bounced' })).toBe('skip-suppressed')
    expect(syncDecision('user@example.com', { ...base, listStatus: 'unsubscribed' })).toBe('skip-unsubscribed')
    expect(syncDecision('user@example.com', { ...base, listStatus: 'pending' })).toBe('existing')
    expect(syncDecision('user@..com', base)).toBe('skip-invalid')
  })
})

describe('@stacksjs/newsletter hardening — double opt-in tokens & unsubscribe headers', () => {
  test('signConfirmationToken / verifyConfirmationToken reject tampering, wrong secret, expiry, and invalid inputs', () => {
    const t0 = 1_700_000_000_000
    expect(() => signConfirmationToken({ subscriptionId: 0, email: 'a@b.com', listId: 1 }, TEST_SECRET)).toThrow(RangeError)
    expect(() => signConfirmationToken({ subscriptionId: 1, email: 'a@b.com', listId: -2 }, TEST_SECRET)).toThrow(RangeError)
    expect(() => signConfirmationToken({ subscriptionId: 1, email: 'bad@..com', listId: 1 }, TEST_SECRET)).toThrow('valid email')
    expect(() => signConfirmationToken({ subscriptionId: 1, email: 'a@b.com', listId: 1, expiresAt: Number.NaN }, TEST_SECRET)).toThrow(RangeError)

    const token = signConfirmationToken({
      subscriptionId: 42,
      email: 'USER@Example.COM',
      listId: 7,
      ttlMs: 30_000,
      nowMs: t0,
    }, TEST_SECRET)

    // Exact expiry boundary is valid; 1ms later is expired
    const valid = verifyConfirmationToken(token, TEST_SECRET, { nowMs: t0 + 30_000 })
    expect(valid).toEqual({
      ok: true,
      payload: { subscriptionId: 42, email: 'user@example.com', listId: 7, expiresAt: t0 + 30_000 },
    })
    expect(verifyConfirmationToken(token, TEST_SECRET, { nowMs: t0 + 30_001 })).toEqual({ ok: false, reason: 'expired' })

    // Tampered payload, tampered sig, wrong prefix, wrong secret, extra dot
    expect(verifyConfirmationToken(token, 'wrong-secret', { nowMs: t0 })).toEqual({ ok: false, reason: 'invalid' })
    expect(verifyConfirmationToken(`${token}x`, TEST_SECRET, { nowMs: t0 })).toEqual({ ok: false, reason: 'invalid' })
    expect(verifyConfirmationToken(`${token}.extra`, TEST_SECRET, { nowMs: t0 })).toEqual({ ok: false, reason: 'invalid' })
    expect(verifyConfirmationToken('legacy-uuid-token', TEST_SECRET, { nowMs: t0 })).toEqual({ ok: false, reason: 'invalid' })
  })

  test('sendConfirmationEmail escapes HTML URL and supports template & query params without touching network', async () => {
    const sent: Array<{ to: string, html: string, confirmUrl: string }> = []
    const res = await sendConfirmationEmail(
      { subscriptionId: 5, email: 'Ada@Example.com', listId: 2 },
      {
        confirmUrl: 'https://example.com/confirm?list=2&ref="quoted"',
        secret: TEST_SECRET,
        send: async (msg) => { sent.push({ to: msg.to, html: msg.html, confirmUrl: msg.confirmUrl }) },
      },
    )
    expect(res.ok).toBe(true)
    expect(res.confirmUrl).toContain('&token=doi.')
    expect(sent).toHaveLength(1)
    expect(sent[0]!.html).toContain('&amp;token=')
    expect(sent[0]!.html).toContain('&quot;quoted&quot;')
  })

  test('buildUnsubscribeHeaders blocks CRLF, control bytes, angle brackets, and non-http protocols', () => {
    const ok = buildUnsubscribeHeaders({
      url: 'https://example.com/unsub/abc',
      mailto: 'unsub@example.com',
    })
    expect(ok['List-Unsubscribe']).toBe('<mailto:unsub@example.com>, <https://example.com/unsub/abc>')
    expect(ok['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')

    for (const badUrl of [
      'javascript:alert(1)',
      'ftp://example.com/unsub',
      'https://example.com/u\r\nBcc: evil@x.com',
      'https://example.com/u\x1b[31m',
      'https://example.com/u><evil',
    ]) {
      expect(() => buildUnsubscribeHeaders({ url: badUrl })).toThrow()
    }

    for (const badMailto of [
      'a@b.com\r\nX-Injected: 1',
      'a@b.com\x07',
      'a@b.com>, <https://evil.com',
      'space in@b.com',
    ]) {
      expect(() => buildUnsubscribeHeaders({ url: 'https://example.com/u', mailto: badMailto })).toThrow()
    }
  })
})

describe('@stacksjs/newsletter hardening — segments, webhooks & delivery', () => {
  test('segment predicates reject null expected values and normalizeSegmentFilter strips invalid base arrays', () => {
    expect(evaluateAttributePredicate({ name: 'nullify' }, { field: 'name', op: 'contains', value: null })).toBe(false)
    expect(evaluateAttributePredicate({ name: 'nullify' }, { field: 'name', op: 'startsWith', value: null })).toBe(false)
    expect(evaluateAttributePredicate({ name: 'isnull' }, { field: 'name', op: 'endsWith', value: null })).toBe(false)

    // Invalid tags/excludeListIds inside segment object must NOT leak through spread
    expect(parseSegmentDefinition(JSON.stringify({ tags: ['', '   '], excludeTags: [''], excludeListIds: [-1, 0, 1.5] }))).toEqual({})
    expect(normalizeSegmentFilter({ segment: { tags: ['  '], excludeListIds: [0, -5] } })).toEqual({})

    // Date window with invalid date string in filter is ignored rather than matching NaN
    const rec = {
      subscriberId: 1,
      email: 'a@b.com',
      listId: 1,
      token: 't1',
      status: 'subscribed',
      source: 'Web ',
      subscribedAt: '2026-03-15 12:00:00',
      tags: ['vip'],
      attributes: {},
    }
    expect(matchesSegment(rec, { sources: ['web'] })).toBe(true)
    expect(matchesSegment(rec, { sources: ['import'] })).toBe(false)
  })

  test('webhook parsers handle NaN/Infinity/overflow numeric timestamps without crashing the batch', () => {
    const sg = parseSendGridEvents([
      { event: 'bounce', email: 'a@example.com', timestamp: Number.NaN, status: '5.1.1' },
      { event: 'bounce', email: 'b@example.com', timestamp: 1e20, status: '5.1.1' },
      { event: 'delivered', email: 'c@example.com', timestamp: 1_700_000_000 },
    ])
    expect(sg).toHaveLength(3)
    expect(sg[0]?.timestamp).toBeUndefined()
    expect(sg[1]?.timestamp).toBeUndefined()
    expect(sg[2]?.timestamp).toBe('2023-11-14T22:13:20.000Z')

    const mg = parseMailgunWebhook({
      'event-data': { event: 'failed', severity: 'permanent', recipient: 'd@example.com', timestamp: Number.POSITIVE_INFINITY },
    })
    expect(mg).toHaveLength(1)
    expect(mg[0]?.timestamp).toBeUndefined()
  })

  test('delivery quota guard, variant allocation, and schedule guard fail closed on edge inputs', () => {
    // Quota bypass attempts with negative or NaN requested/used/limit must throw
    expect(() => assertUsageAvailable([{ meter: 'sends', used: 100, limit: 100, requested: -5 }])).toThrow('Usage limit exceeded')
    expect(() => assertUsageAvailable([{ meter: 'sends', used: 10, limit: 100, requested: Number.NaN }])).toThrow('Usage limit exceeded')
    expect(() => assertUsageAvailable([{ meter: 'sends', used: 0, limit: -1, requested: 0 }])).toThrow('Usage limit exceeded')
    expect(() => assertUsageAvailable([{ meter: 'sends', used: Number.POSITIVE_INFINITY, limit: null, requested: 1 }])).toThrow('Usage limit exceeded')
    expect(() => assertUsageAvailable([{ meter: 'sends', used: 100, limit: 100, requested: 0 }])).not.toThrow()

    // Variant allocation rejects zero total, empty, NaN, Infinity
    expect(() => allocateDeliveryVariant('u1', [])).toThrow()
    expect(() => allocateDeliveryVariant('u1', [{ id: 'a', allocation: 0 }, { id: 'b', allocation: 0 }])).toThrow()
    expect(() => allocateDeliveryVariant('u1', [{ id: 'a', allocation: Number.NaN }])).toThrow()
    expect(() => allocateDeliveryVariant('u1', [{ id: 'a', allocation: Number.POSITIVE_INFINITY }])).toThrow()

    // Case-insensitive A/B assignment produces identical variant for same recipient
    const variants = [{ name: 'A', subject: 'A', allocation: 50 }, { name: 'B', subject: 'B', allocation: 50 }]
    const v1 = assignCampaignVariant(99, 'Alice@Example.COM', variants)
    const v2 = assignCampaignVariant(99, '  alice@example.com ', variants)
    expect(v1.id).toBe(v2.id)
    expect(allocateCampaignRecipients(99, [{ subscriberId: 1, email: 'alice@example.com', listId: 1, token: 't', status: 'subscribed' }], variants)).toHaveLength(1)
    expect(campaignVariantsFromRow({ channel_settings: '{broken' })).toEqual([])

    // Schedule guard rejects unparseable dates & status drift
    expect(shouldRunScheduledCampaign({ status: 'paused', scheduled_at: '2026-06-01T10:00:00Z' }, '2026-06-01T10:00:00Z')).toBe(false)
    expect(shouldRunScheduledCampaign({ status: 'scheduled', scheduled_at: 'not-a-date' }, '2026-06-01T10:00:00Z')).toBe(false)
    expect(shouldRunScheduledCampaign({ status: 'scheduled', scheduled_at: '2026-06-01T10:00:00Z' }, '2026-06-01T10:00:00.000Z')).toBe(true)

    expect(classifyDeliveryFailure(500, 'recipient stop')).toBe('suppressed')
    expect(deliveryIdempotencyKey({ teamId: 1, campaignId: 2, channel: 'email', recipient: ' A@B.COM ' })).toBe('delivery:1:2:email:a@b.com:once')
  })
})
