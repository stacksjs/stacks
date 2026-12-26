import type { BounceCounterStore, CampaignRecipient } from '../src/index'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const DB_PATH = join(tmpdir(), `stacks-newsletter-deep-edge-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'testing'

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig, sqlDateTime } = await import('@stacksjs/database')
const {
  evaluateAttributePredicate,
  filterRecipientsBySegment,
  ingestNewsletterWebhook,
  matchesSegment,
  normalizeSegmentFilter,
  parseMailgunWebhook,
  parseSegmentDefinition,
  parseSendGridEvents,
  parseSesNotification,
  recordBounce,
  recordComplaint,
  resetSoftBounceCounts,
} = await import('../src/index')

async function forceConfig(): Promise<void> {
  const release = await acquireDbConfigLock()
  try {
    await ensureDatabaseConfigLoaded()
    initializeDbConfig({
      app: { env: 'testing' },
      database: {
        default: 'sqlite',
        connections: { sqlite: { database: DB_PATH, prefix: '' } },
      },
    })
  }
  finally {
    release()
  }
}

beforeAll(async () => {
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(`${DB_PATH}${suffix}`))
      unlinkSync(`${DB_PATH}${suffix}`)
  }
  await forceConfig()

  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS subscribers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid VARCHAR(255),
      email VARCHAR(255) NOT NULL UNIQUE,
      status VARCHAR(32) NOT NULL DEFAULT 'subscribed',
      source VARCHAR(100),
      unsubscribed_at TIMESTAMP,
      created_at TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()

  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS email_list_subscribers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid VARCHAR(255),
      email_list_id INTEGER NOT NULL,
      subscriber_id INTEGER NOT NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'subscribed',
      source VARCHAR(100),
      subscribed_at TIMESTAMP,
      unsubscribed_at TIMESTAMP,
      created_at TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()
})

beforeEach(async () => {
  resetSoftBounceCounts()
  await db.unsafe('DELETE FROM email_list_subscribers').execute()
  await db.unsafe('DELETE FROM subscribers').execute()
})

afterEach(() => {
  resetSoftBounceCounts()
})

afterAll(() => {
  resetSoftBounceCounts()
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(`${DB_PATH}${suffix}`))
      unlinkSync(`${DB_PATH}${suffix}`)
  }
})

async function seedSubscriber(email: string, listIds: number[] = [1]): Promise<number> {
  const now = sqlDateTime()
  await db.insertInto('subscribers').values({
    uuid: `sub-${Math.random().toString(36).slice(2)}`,
    email,
    status: 'subscribed',
    created_at: now,
    updated_at: now,
  }).execute()
  const row = await db.selectFrom('subscribers').where('email', '=', email).select(['id']).executeTakeFirst() as { id: number }
  for (const listId of listIds) {
    await db.insertInto('email_list_subscribers').values({
      uuid: `piv-${Math.random().toString(36).slice(2)}`,
      email_list_id: listId,
      subscriber_id: row.id,
      status: 'subscribed',
      created_at: now,
      updated_at: now,
    }).execute()
  }
  return Number(row.id)
}

function makeRecipient(overrides: Partial<CampaignRecipient> = {}): CampaignRecipient {
  return {
    subscriberId: 1,
    email: 'user@example.com',
    listId: 1,
    token: 'tok-1',
    status: 'subscribed',
    source: 'landing',
    subscribedAt: '2026-03-15 12:00:00',
    tags: ['vip', 'Beta'],
    attributes: {},
    ...overrides,
  }
}

describe('@stacksjs/newsletter deep edge cases — segments & attribute predicates', () => {
  test('evaluateAttributePredicate handles missing, null, empty, falsy, array, nested dot-paths, and prototype keys', () => {
    const attrs = {
      count: 0,
      active: false,
      blank: '',
      nullable: null,
      name: 'Alice Wonder',
      roles: ['admin', 'editor', 42],
      profile: {
        tier: 'pro',
        address: { country: 'CA', zip: 'H2X' },
        emptyNested: null,
      },
      'flat.dotted': 'literal-wins',
    }

    // exists / notExists: 0 and false exist; '', null, undefined do NOT
    expect(evaluateAttributePredicate(attrs, { field: 'count', op: 'exists' })).toBe(true)
    expect(evaluateAttributePredicate(attrs, { field: 'active', op: 'exists' })).toBe(true)
    expect(evaluateAttributePredicate(attrs, { field: 'blank', op: 'exists' })).toBe(false)
    expect(evaluateAttributePredicate(attrs, { field: 'nullable', op: 'exists' })).toBe(false)
    expect(evaluateAttributePredicate(attrs, { field: 'missing', op: 'exists' })).toBe(false)
    expect(evaluateAttributePredicate(undefined, { field: 'missing', op: 'notExists' })).toBe(true)
    expect(evaluateAttributePredicate(attrs, { field: 'profile.emptyNested', op: 'notExists' })).toBe(true)

    // Nested path & flat dotted key precedence & prototype safety
    expect(evaluateAttributePredicate(attrs, { field: 'profile.address.country', op: 'eq', value: 'CA' })).toBe(true)
    expect(evaluateAttributePredicate(attrs, { field: 'profile.address.missing.deep', op: 'notExists' })).toBe(true)
    expect(evaluateAttributePredicate(attrs, { field: 'flat.dotted', op: 'eq', value: 'literal-wins' })).toBe(true)
    expect(evaluateAttributePredicate(attrs, { field: 'toString', op: 'exists' })).toBe(false)
    expect(evaluateAttributePredicate(attrs, { field: 'profile.constructor', op: 'exists' })).toBe(false)

    // eq / neq with null vs undefined vs string-number coercion
    expect(evaluateAttributePredicate(attrs, { field: 'count', op: 'eq', value: '0' })).toBe(true)
    expect(evaluateAttributePredicate(attrs, { field: 'nullable', op: 'eq', value: null })).toBe(true)
    expect(evaluateAttributePredicate(attrs, { field: 'nullable', op: 'eq', value: undefined })).toBe(false)
    expect(evaluateAttributePredicate(attrs, { field: 'missing', op: 'neq', value: 'x' })).toBe(true)

    // contains on array vs string vs missing/null
    expect(evaluateAttributePredicate(attrs, { field: 'roles', op: 'contains', value: 'editor' })).toBe(true)
    expect(evaluateAttributePredicate(attrs, { field: 'roles', op: 'contains', value: 42 })).toBe(true)
    expect(evaluateAttributePredicate(attrs, { field: 'roles', op: 'contains', value: '42' })).toBe(false)
    expect(evaluateAttributePredicate(attrs, { field: 'name', op: 'contains', value: 'WONDER' })).toBe(true)
    expect(evaluateAttributePredicate(attrs, { field: 'nullable', op: 'contains', value: 'a' })).toBe(false)

    // startsWith / endsWith / in / notIn
    expect(evaluateAttributePredicate(attrs, { field: 'name', op: 'startsWith', value: 'alice' })).toBe(true)
    expect(evaluateAttributePredicate(attrs, { field: 'name', op: 'endsWith', value: 'WONDER' })).toBe(true)
    expect(evaluateAttributePredicate(attrs, { field: 'count', op: 'startsWith', value: '0' })).toBe(false)
    expect(evaluateAttributePredicate(attrs, { field: 'profile.tier', op: 'in', value: ['pro', 'enterprise'] })).toBe(true)
    expect(evaluateAttributePredicate(attrs, { field: 'profile.tier', op: 'in', value: 'pro' })).toBe(false)
    expect(evaluateAttributePredicate(attrs, { field: 'profile.tier', op: 'notIn', value: ['free'] })).toBe(true)
    expect(evaluateAttributePredicate(attrs, { field: 'profile.tier', op: 'notIn', value: 'not-array' })).toBe(true)

    // Numeric comparisons require typeof === 'number'
    expect(evaluateAttributePredicate({ score: 10 }, { field: 'score', op: 'gt', value: 9 })).toBe(true)
    expect(evaluateAttributePredicate({ score: 10 }, { field: 'score', op: 'gte', value: 10 })).toBe(true)
    expect(evaluateAttributePredicate({ score: 10 }, { field: 'score', op: 'lt', value: 11 })).toBe(true)
    expect(evaluateAttributePredicate({ score: 10 }, { field: 'score', op: 'lte', value: 10 })).toBe(true)
    expect(evaluateAttributePredicate({ score: '10' }, { field: 'score', op: 'gte', value: 10 })).toBe(false)
    expect(evaluateAttributePredicate({ score: null }, { field: 'score', op: 'lt', value: 10 })).toBe(false)
  })

  test('matchesSegment, normalizeSegmentFilter, and parseSegmentDefinition handle tag exclusions, date windows, and malformed JSON', () => {
    expect(parseSegmentDefinition('')).toEqual({})
    expect(parseSegmentDefinition('{bad json')).toEqual({})
    expect(parseSegmentDefinition([1, 2, 3])).toEqual({})
    expect(normalizeSegmentFilter({
      tags: [' VIP ', 'vip', ''],
      excludeListIds: [3, -1, 0, 1.5, 3],
    })).toEqual({
      tags: ['vip'],
      excludeListIds: [3],
    })

    const r1 = makeRecipient({
      subscriberId: 1,
      tags: ['VIP', 'beta'],
      subscribedAt: '2026-03-15 12:00:00',
      attributes: { plan: 'pro', spend: 250 },
    })
    const r2 = makeRecipient({
      subscriberId: 2,
      tags: ['beta'],
      subscribedAt: null,
      attributes: { plan: 'free', spend: 0 },
    })

    // excludeTags overrides required tags; excludedSubscriberIds wins first
    expect(matchesSegment(r1, { tags: ['vip'], excludeTags: ['BETA'] })).toBe(false)
    expect(matchesSegment(r1, { tags: ['vip'] }, new Set([1]))).toBe(false)

    // tagsMatch: 'any' vs 'all'
    expect(matchesSegment(r2, { tags: ['vip', 'beta'], tagsMatch: 'all' })).toBe(false)
    expect(matchesSegment(r2, { tags: ['vip', 'beta'], tagsMatch: 'any' })).toBe(true)

    // Date window rejects null subscribedAt and enforces inclusive boundaries
    expect(matchesSegment(r2, { subscribedAfter: '2026-01-01T00:00:00Z' })).toBe(false)
    expect(matchesSegment(r1, { subscribedAfter: '2026-03-15T12:00:00Z', subscribedBefore: '2026-03-15T12:00:00Z' })).toBe(true)
    expect(matchesSegment(r1, { subscribedAfter: '2026-03-15T12:00:01Z' })).toBe(false)

    // attributeLogic: 'any' vs 'all'
    const matched = filterRecipientsBySegment([r1, r2], {
      attributeLogic: 'any',
      attributes: [
        { field: 'plan', op: 'eq', value: 'pro' },
        { field: 'spend', op: 'gt', value: 1000 },
      ],
    })
    expect(matched.map(r => r.subscriberId)).toEqual([1])
  })
})

describe('@stacksjs/newsletter deep edge cases — bounce classification & threshold escalation', () => {
  test('recordBounce escalates soft bounces at threshold, resets counter, and hard bounces immediately across all lists', async () => {
    await expect(recordBounce('   ', { type: 'hard' })).rejects.toThrow('requires an email')
    await expect(recordComplaint('')).rejects.toThrow('requires an email')

    const subId = await seedSubscriber('soft@example.com', [1, 2])

    // Soft bounces 1 & 2 stay soft_bounced without mutating subscriber
    const b1 = await recordBounce('  SOFT@Example.COM ', { type: 'soft', reason: 'Mailbox full' })
    expect(b1).toMatchObject({ email: 'soft@example.com', softBounceCount: 1, thresholdReached: false, status: 'soft_bounced', updatedSubscribers: 0 })

    const b2 = await recordBounce('soft@example.com', { type: 'soft', reason: 'Mailbox full' })
    expect(b2).toMatchObject({ softBounceCount: 2, thresholdReached: false, status: 'soft_bounced', updatedSubscribers: 0 })

    // 3rd soft bounce crosses default threshold=3 -> permanently 'bounced' across both lists & resets counter
    const b3 = await recordBounce('soft@example.com', { type: 'soft', reason: 'Mailbox full' })
    expect(b3).toMatchObject({ softBounceCount: 3, thresholdReached: true, status: 'bounced', updatedSubscribers: 1, updatedMemberships: 2 })

    const subRow = await db.selectFrom('subscribers').where('id', '=', subId).select(['status']).executeTakeFirst() as { status: string }
    expect(subRow.status).toBe('bounced')

    // Counter was reset after escalation: a subsequent soft bounce starts back at 1
    const b4 = await recordBounce('soft@example.com', { type: 'soft' })
    expect(b4.softBounceCount).toBe(1)
    expect(b4.thresholdReached).toBe(false)

    // Custom BounceCounterStore & clamped threshold (0 -> 1)
    const counts = new Map<string, number>()
    const customStore: BounceCounterStore = {
      increment: e => {
        const next = (counts.get(e) ?? 0) + 1
        counts.set(e, next)
        return next
      },
      get: e => counts.get(e) ?? 0,
      reset: e => { counts.delete(e) },
    }
    await seedSubscriber('once@example.com', [1])
    const immediateSoft = await recordBounce('once@example.com', { type: 'soft', softBounceThreshold: 0, store: customStore })
    expect(immediateSoft.thresholdReached).toBe(true)
    expect(immediateSoft.status).toBe('bounced')
    expect(counts.has('once@example.com')).toBe(false)

    // Complaint suppresses subscriber + all list memberships globally
    const compId = await seedSubscriber('abuse@example.com', [1, 2, 3])
    const complaint = await recordComplaint('ABUSE@example.com', { reason: 'abuse' })
    expect(complaint).toMatchObject({ email: 'abuse@example.com', status: 'complained', updatedSubscribers: 1, updatedMemberships: 3 })
    const compRow = await db.selectFrom('subscribers').where('id', '=', compId).select(['status']).executeTakeFirst() as { status: string }
    expect(compRow.status).toBe('complained')
  })

  test('provider webhook parsers classify SES, SendGrid, and Mailgun hard/soft bounces and malformed payloads safely', async () => {
    // Malformed payloads return empty array
    expect(parseSesNotification(null)).toEqual([])
    expect(parseSesNotification('{invalid')).toEqual([])
    expect(parseSendGridEvents('not-json')).toEqual([])
    expect(parseMailgunWebhook(42)).toEqual([])

    // SES SNS-wrapped Permanent (hard) vs Transient (soft) bounce
    const sesWrapped = {
      Type: 'Notification',
      Message: JSON.stringify({
        notificationType: 'Bounce',
        mail: { messageId: 'ses-1' },
        bounce: {
          bounceType: 'Permanent',
          bounceSubType: 'General',
          bouncedRecipients: [
            { emailAddress: 'Hard@Example.com', diagnosticCode: '550 5.1.1 User unknown' },
            { emailAddress: '' }, // skipped
          ],
        },
      }),
    }
    const sesHard = parseSesNotification(sesWrapped)
    expect(sesHard).toHaveLength(1)
    expect(sesHard[0]).toMatchObject({ provider: 'ses', event: 'bounce', email: 'hard@example.com', bounceType: 'hard', reason: '550 5.1.1 User unknown' })

    const sesSoft = parseSesNotification({
      notificationType: 'Bounce',
      bounce: { bounceType: 'Transient', bouncedRecipients: [{ emailAddress: 'temp@example.com' }] },
    })
    expect(sesSoft[0]?.bounceType).toBe('soft')

    // SendGrid batch: 4.x / blocked => soft; deferred (a retry) => nothing; 5.x / dropped => hard; spamreport => complaint
    const sgEvents = parseSendGridEvents([
      { event: 'bounce', email: 'a@x.com', status: '4.2.2', reason: 'mailbox full' },
      { event: 'bounce', email: 'b@x.com', type: 'blocked', status: '5.7.1' },
      { event: 'bounce', email: 'c@x.com', status: '5.1.1', reason: 'no such user' },
      { event: 'deferred', email: 'd@x.com', response: '421 try later' },
      { event: 'dropped', email: 'e@x.com', reason: 'Bounced Address' },
      { event: 'spamreport', email: 'f@x.com' },
      { event: 'dropped', email: 'g@x.com', reason: 'Recipient List over Package Quota' },
      { event: 'dropped', email: 'h@x.com', reason: 'Unsubscribed Address' },
      { event: 'dropped', email: 'i@x.com', reason: 'Spam Reporting Address' },
    ])
    expect(sgEvents.map(e => [e.email, e.event, e.bounceType])).toEqual([
      ['a@x.com', 'bounce', 'soft'],
      ['b@x.com', 'bounce', 'soft'],
      ['c@x.com', 'bounce', 'hard'],
      ['e@x.com', 'dropped', 'hard'],
      ['f@x.com', 'complaint', undefined],
      ['g@x.com', 'dropped', 'soft'],
      ['h@x.com', 'unsubscribe', undefined],
      ['i@x.com', 'complaint', undefined],
    ])

    // Mailgun v3 temporary vs permanent & legacy bounced
    // A temporary failure is a retry in progress, not a bounce.
    const mgRetry = parseMailgunWebhook({
      'event-data': { event: 'failed', severity: 'temporary', recipient: 'mg-soft@x.com', 'delivery-status': { message: 'greylisted' } },
    })
    expect(mgRetry).toEqual([])

    const mgHard = parseMailgunWebhook({ event: 'bounced', recipient: 'mg-hard@x.com', error: '550 invalid' })
    expect(mgHard[0]).toMatchObject({ provider: 'mailgun', event: 'bounce', bounceType: 'hard', reason: '550 invalid' })

    // End-to-end ingestNewsletterWebhook
    await seedSubscriber('dropped@x.com', [1])
    const ingested = await ingestNewsletterWebhook('sendgrid', [
      { event: 'dropped', email: 'dropped@x.com', reason: 'Invalid' },
      { event: 'delivered', email: 'ok@x.com' },
    ])
    expect(ingested).toMatchObject({ provider: 'sendgrid', processed: 2, bounces: 1, complaints: 0, unsubscribes: 0 })
    const row = await db.selectFrom('subscribers').where('email', '=', 'dropped@x.com').select(['status']).executeTakeFirst() as { status: string }
    expect(row.status).toBe('bounced')

    // Three drops over the plan's quota are three facts about the account.
    await seedSubscriber('quota@x.com', [1])
    const quota = Array.from({ length: 3 }, () => ({ event: 'dropped', email: 'quota@x.com', reason: 'Recipient List over Package Quota' }))
    expect(await ingestNewsletterWebhook('sendgrid', quota)).toMatchObject({ processed: 3, bounces: 0 })
    const kept = await db.selectFrom('subscribers').where('email', '=', 'quota@x.com').select(['status']).executeTakeFirst() as { status: string }
    expect(kept.status).not.toBe('bounced')
  })
})
