import type { CampaignRecipient, CampaignRow } from '../src/index'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const DB_PATH = join(tmpdir(), `stacks-newsletter-upgrades-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'testing'

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig, sqlDateTime } = await import('@stacksjs/database')
const {
  allocateCampaignRecipients,
  assignCampaignVariant,
  campaigns,
  campaignStats,
  confirm,
  ingestNewsletterWebhook,
  lists,
  matchesSegment,
  parseMailgunWebhook,
  parseSendGridEvents,
  parseSesNotification,
  pauseCampaign,
  recordBounce,
  recordCampaignClick,
  recordCampaignOpen,
  recordComplaint,
  resetSoftBounceCounts,
  resolveCampaignRecipients,
  resumeCampaign,
  sendConfirmationEmail,
  signConfirmationToken,
  subscribe,
  verifyConfirmationToken,
} = await import('../src/index')

const TEST_SECRET = 'newsletter-test-hmac-secret-key-32bytes!'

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
    CREATE TABLE IF NOT EXISTS email_lists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid VARCHAR(255),
      name VARCHAR(255) NOT NULL,
      slug VARCHAR(255) NOT NULL UNIQUE,
      description TEXT,
      status VARCHAR(32) DEFAULT 'active',
      is_public BOOLEAN DEFAULT 1,
      double_opt_in BOOLEAN DEFAULT 1,
      subscriber_count INTEGER DEFAULT 0,
      active_count INTEGER DEFAULT 0,
      unsubscribed_count INTEGER DEFAULT 0,
      bounced_count INTEGER DEFAULT 0,
      created_at TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()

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

  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS campaigns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid VARCHAR(255),
      name VARCHAR(255) NOT NULL,
      description TEXT,
      type VARCHAR(32) NOT NULL DEFAULT 'email',
      status VARCHAR(32) NOT NULL DEFAULT 'draft',
      subject VARCHAR(255),
      template TEXT,
      text TEXT,
      from_name VARCHAR(100),
      from_address VARCHAR(255),
      email_list_id INTEGER,
      segment_definition TEXT,
      channel_settings TEXT,
      experiment_metric VARCHAR(64),
      scheduled_at TIMESTAMP,
      sent_at TIMESTAMP,
      sent_count INTEGER DEFAULT 0,
      created_at TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()

  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS campaign_sends (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid VARCHAR(255),
      campaign_id INTEGER NOT NULL,
      subscriber_id INTEGER,
      email_list_id INTEGER,
      status VARCHAR(32) NOT NULL DEFAULT 'queued',
      channel VARCHAR(32) NOT NULL DEFAULT 'email',
      recipient VARCHAR(255) NOT NULL,
      idempotency_key VARCHAR(255) NOT NULL UNIQUE,
      provider_message_id VARCHAR(255),
      error TEXT,
      sent_at TIMESTAMP,
      delivered_at TIMESTAMP,
      opened_at TIMESTAMP,
      clicked_at TIMESTAMP,
      failed_at TIMESTAMP,
      metadata TEXT,
      created_at TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()
})

beforeEach(async () => {
  await forceConfig()
  resetSoftBounceCounts()
  await db.unsafe('DELETE FROM campaign_sends').execute()
  await db.unsafe('DELETE FROM campaigns').execute()
  await db.unsafe('DELETE FROM email_list_subscribers').execute()
  await db.unsafe('DELETE FROM subscribers').execute()
  await db.unsafe('DELETE FROM email_lists').execute()
})

afterAll(() => {
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      if (existsSync(`${DB_PATH}${suffix}`))
        unlinkSync(`${DB_PATH}${suffix}`)
    }
    catch {
      // best effort cleanup
    }
  }
})

describe('bounce & complaint ingestion + suppression on subscribe()', () => {
  test('hard bounce immediately marks subscriber and all lists bounced; soft bounce transitions at threshold', async () => {
    await lists.create({ name: 'Weekly', slug: 'weekly' })
    await lists.create({ name: 'Product', slug: 'product' })
    await subscribe('hard@example.com', { list: 'weekly' })
    await subscribe('hard@example.com', { list: 'product' })

    const hardRes = await recordBounce('Hard@Example.com', { type: 'hard', reason: 'Mailbox does not exist' })
    expect(hardRes.status).toBe('bounced')
    expect(hardRes.thresholdReached).toBe(true)
    expect(hardRes.updatedMemberships).toBe(2)

    const hardSub = await db.selectFrom('subscribers').select(['status']).where('email', '=', 'hard@example.com').executeTakeFirst() as { status: string }
    expect(hardSub.status).toBe('bounced')

    // Re-subscribing a bounced address reports { status: 'bounced', suppressed: true }
    const blocked = await subscribe('hard@example.com', { list: 'weekly' })
    expect(blocked.status).toBe('bounced')
    expect(blocked.suppressed).toBe(true)
    expect(blocked.reactivated).toBe(false)

    // forceResubscribe explicitly overrides suppression
    const forced = await subscribe('hard@example.com', { list: 'weekly', forceResubscribe: true })
    expect(forced.status).toBe('subscribed')
    expect(forced.suppressed).toBe(false)
    expect(forced.reactivated).toBe(true)

    // Soft bounces: threshold 3
    await subscribe('soft@example.com', { list: 'weekly' })
    const s1 = await recordBounce('soft@example.com', { type: 'soft', reason: 'Mailbox full', softBounceThreshold: 3 })
    expect(s1).toMatchObject({ status: 'soft_bounced', softBounceCount: 1, thresholdReached: false })
    const s2 = await recordBounce('soft@example.com', { type: 'soft', reason: 'Mailbox full', softBounceThreshold: 3 })
    expect(s2).toMatchObject({ status: 'soft_bounced', softBounceCount: 2, thresholdReached: false })
    const s3 = await recordBounce('soft@example.com', { type: 'soft', reason: 'Mailbox full', softBounceThreshold: 3 })
    expect(s3).toMatchObject({ status: 'bounced', softBounceCount: 3, thresholdReached: true, updatedMemberships: 1 })
  })

  test('recordComplaint immediately marks subscriber complained across all lists', async () => {
    await lists.create({ name: 'News', slug: 'news' })
    await lists.create({ name: 'Promos', slug: 'promos' })
    await subscribe('fbl@example.com', { list: 'news' })
    await subscribe('fbl@example.com', { list: 'promos' })

    const res = await recordComplaint('fbl@example.com', { reason: 'abuse' })
    expect(res.status).toBe('complained')
    expect(res.updatedMemberships).toBe(2)

    const retry = await subscribe('fbl@example.com', { list: 'news' })
    expect(retry.status).toBe('complained')
    expect(retry.suppressed).toBe(true)
  })

  test('parses and ingests SES, SendGrid, and Mailgun webhooks', async () => {
    await lists.create({ name: 'Main', slug: 'main' })
    await subscribe('ses-hard@example.com', { list: 'main' })
    await subscribe('sg-spam@example.com', { list: 'main' })
    await subscribe('mg-bounce@example.com', { list: 'main' })

    // SNS-wrapped SES Permanent Bounce
    const sesPayload = {
      Type: 'Notification',
      Message: JSON.stringify({
        notificationType: 'Bounce',
        mail: { messageId: 'ses-msg-1' },
        bounce: {
          bounceType: 'Permanent',
          bounceSubType: 'General',
          timestamp: '2026-06-01T12:00:00Z',
          bouncedRecipients: [{ emailAddress: 'ses-hard@example.com', diagnosticCode: '550 5.1.1 User unknown' }],
        },
      }),
    }
    expect(parseSesNotification(sesPayload)).toHaveLength(1)
    const sesIngested = await ingestNewsletterWebhook('ses', sesPayload)
    expect(sesIngested).toMatchObject({ provider: 'ses', processed: 1, bounces: 1, complaints: 0 })

    // SendGrid batch with spamreport + blocked soft bounce
    const sgPayload = [
      { email: 'sg-spam@example.com', event: 'spamreport', sg_message_id: 'sg-1', timestamp: 1_700_000_000 },
      { email: 'sg-soft@example.com', event: 'bounce', type: 'blocked', status: '4.2.2', reason: 'Mailbox full' },
    ]
    const sgParsed = parseSendGridEvents(sgPayload)
    expect(sgParsed.map(e => [e.event, e.bounceType])).toEqual([['complaint', undefined], ['bounce', 'soft']])
    const sgIngested = await ingestNewsletterWebhook('sendgrid', sgPayload)
    expect(sgIngested).toMatchObject({ provider: 'sendgrid', processed: 2, bounces: 1, complaints: 1 })

    // Mailgun v3 permanent failure
    const mgPayload = {
      'event-data': {
        'event': 'failed',
        'severity': 'permanent',
        'recipient': 'mg-bounce@example.com',
        'delivery-status': { description: '550 No such user' },
        'message': { headers: { 'message-id': 'mg-1' } },
        'timestamp': 1_700_000_001,
      },
    }
    expect(parseMailgunWebhook(mgPayload)[0]).toMatchObject({ provider: 'mailgun', event: 'bounce', bounceType: 'hard' })
    const mgIngested = await ingestNewsletterWebhook('mailgun', mgPayload)
    expect(mgIngested).toMatchObject({ provider: 'mailgun', processed: 1, bounces: 1 })

    const rows = await db.selectFrom('subscribers').select(['email', 'status']).execute() as Array<{ email: string, status: string }>
    const byEmail = Object.fromEntries(rows.map(r => [r.email, r.status]))
    expect(byEmail['ses-hard@example.com']).toBe('bounced')
    expect(byEmail['sg-spam@example.com']).toBe('complained')
    expect(byEmail['mg-bounce@example.com']).toBe('bounced')
  })
})

describe('expiring HMAC double opt-in tokens & sendConfirmationEmail', () => {
  test('signs, verifies, expires, and confirms without leaking permanent unsubscribe UUID', async () => {
    const digest = await lists.create({ name: 'Digest', slug: 'digest', doubleOptIn: true })
    const sub = await subscribe('doi@example.com', { list: 'digest', confirmation: 'list' })
    expect(sub.pending).toBe(true)

    const nowMs = 1_700_000_000_000
    const token = signConfirmationToken({
      subscriptionId: sub.subscriberId,
      email: sub.email,
      listId: digest.id,
      nowMs,
    }, TEST_SECRET)
    expect(token.startsWith('doi.')).toBe(true)
    expect(token).not.toBe(sub.token)

    // Valid within 24h TTL
    const valid = verifyConfirmationToken(token, TEST_SECRET, { nowMs: nowMs + 60_000 })
    expect(valid.ok).toBe(true)

    // Expired after 24h TTL
    const expired = verifyConfirmationToken(token, TEST_SECRET, { nowMs: nowMs + 25 * 60 * 60 * 1000 })
    expect(expired).toEqual({ ok: false, reason: 'expired' })

    const expiredConfirm = await confirm(token, { secret: TEST_SECRET, nowMs: nowMs + 25 * 60 * 60 * 1000 })
    expect(expiredConfirm).toEqual({ ok: false, expired: true })

    // sendConfirmationEmail issues expiring token and calls injectable send
    const sentMessages: Array<{ to: string, confirmUrl: string, token: string }> = []
    const mailRes = await sendConfirmationEmail(
      { subscriberId: sub.subscriberId, email: sub.email, listId: digest.id },
      {
        confirmUrl: 'https://app.test/newsletter/confirm',
        secret: TEST_SECRET,
        send: async msg => { sentMessages.push({ to: msg.to, confirmUrl: msg.confirmUrl, token: msg.token }) },
      },
    )
    expect(mailRes.ok).toBe(true)
    expect(sentMessages).toHaveLength(1)
    expect(sentMessages[0]!.confirmUrl).toContain('?token=doi.')
    expect(sentMessages[0]!.confirmUrl).not.toContain(sub.token)

    // Confirm with the freshly issued signed token
    const confirmed = await confirm(sentMessages[0]!.token, { secret: TEST_SECRET })
    expect(confirmed).toEqual({ ok: true, email: 'doi@example.com', listId: digest.id })
  })
})

describe('audience segmentation, tags & exclusion lists', () => {
  test('matchesSegment evaluates tags, excludeTags, date window, and custom attribute predicates', () => {
    const rec: CampaignRecipient = {
      subscriberId: 1,
      email: 'vip@example.com',
      listId: 1,
      token: 'tok-1',
      status: 'subscribed',
      source: 'web',
      subscribedAt: '2026-05-15 10:00:00',
      tags: ['vip', 'beta'],
      attributes: { plan: { tier: 'pro' }, spend: 250, country: 'US' },
    }

    expect(matchesSegment(rec, {
      tags: ['vip'],
      excludeTags: ['churned'],
      subscribedAfter: '2026-05-01 00:00:00',
      subscribedBefore: '2026-05-31 23:59:59',
      attributes: [
        { field: 'plan.tier', op: 'eq', value: 'pro' },
        { field: 'spend', op: 'gte', value: 100 },
        { field: 'country', op: 'in', value: ['US', 'CA'] },
      ],
    })).toBe(true)

    expect(matchesSegment(rec, { excludeTags: ['beta'] })).toBe(false)
    expect(matchesSegment(rec, { subscribedAfter: '2026-06-01 00:00:00' })).toBe(false)
    expect(matchesSegment(rec, { attributes: [{ field: 'spend', op: 'gt', value: 500 }] })).toBe(false)
  })

  test('resolveCampaignRecipients honors excludeListIds, tags, excludeTags, and global suppression', async () => {
    const allUsers = await lists.create({ name: 'All Users', slug: 'all-users' })
    const customers = await lists.create({ name: 'Paying Customers', slug: 'customers' })

    const s1 = await subscribe('alice@example.com', { list: 'all-users' })
    const s2 = await subscribe('bob@example.com', { list: 'all-users' })
    const s3 = await subscribe('carol@example.com', { list: 'all-users' })
    const s4 = await subscribe('bounced@example.com', { list: 'all-users' })

    // Bob is also in the excluded customers list; bounced@ is bounced
    await subscribe('bob@example.com', { list: 'customers' })
    await recordBounce('bounced@example.com', { type: 'hard' })

    const metadata = new Map([
      [s1.subscriberId, { tags: ['trial', 'enterprise'], attributes: { seats: 10 } }],
      [s2.subscriberId, { tags: ['trial'], attributes: { seats: 5 } }],
      [s3.subscriberId, { tags: ['trial', 'internal'], attributes: { seats: 2 } }],
      [s4.subscriberId, { tags: ['trial'], attributes: { seats: 10 } }],
    ])

    const recipients = await resolveCampaignRecipients(allUsers.id, {
      tags: ['trial'],
      excludeListIds: [customers.id],
      excludeTags: ['internal'],
      subscriberMetadata: metadata,
    })

    expect(recipients.map(r => r.email)).toEqual(['alice@example.com'])
  })
})

describe('campaign A/B testing, pause/resume, tracking stats & timestamp fix', () => {
  test('allocates A/B variants deterministically via allocateDeliveryVariant and resolves on campaigns.recipients()', async () => {
    const list = await lists.create({ name: 'Launch', slug: 'launch' })
    for (let i = 1; i <= 20; i++)
      await subscribe(`user${i}@example.com`, { list: 'launch' })

    const campaign = await campaigns.create({
      name: 'Subject Line Test',
      subject: 'Default Subject',
      template: 'launch',
      emailListId: list.id,
      experimentMetric: 'open_rate',
      variants: [
        { id: 'A', name: 'Control', subject: 'Welcome A', allocation: 50 },
        { id: 'B', name: 'Treatment', subject: 'Welcome B', allocation: 50 },
      ],
    })

    // CampaignRow has no phantom .update() method at runtime
    const typedRow: CampaignRow = campaign
    expect('update' in typedRow).toBe(false)

    // Deterministic assignment
    const firstPick = assignCampaignVariant(campaign.id, 'user1@example.com', [
      { id: 'A', name: 'Control', allocation: 50 },
      { id: 'B', name: 'Treatment', allocation: 50 },
    ])
    const secondPick = assignCampaignVariant(campaign.id, 'USER1@example.com', [
      { id: 'A', name: 'Control', allocation: 50 },
      { id: 'B', name: 'Treatment', allocation: 50 },
    ])
    expect(firstPick.id).toBe(secondPick.id)

    const assigned = await campaigns.recipients(campaign.id)
    expect(assigned).toHaveLength(20)
    expect(assigned.every(r => r.variant?.id === 'A' || r.variant?.id === 'B')).toBe(true)

    const allocated = allocateCampaignRecipients(campaign.id, assigned, [
      { id: 'A', name: 'Control', allocation: 50 },
      { id: 'B', name: 'Treatment', allocation: 50 },
    ])
    expect(allocated.some(a => a.variant.id === 'A')).toBe(true)
    expect(allocated.some(a => a.variant.id === 'B')).toBe(true)
  })

  test('pauseCampaign and resumeCampaign honor paused status and preserve schedule', async () => {
    const list = await lists.create({ name: 'Digest', slug: 'digest' })
    const future = sqlDateTime(new Date(Date.now() + 3600_000))
    const campaign = await campaigns.create({
      name: 'Scheduled Digest',
      subject: 'Hello',
      template: 'digest',
      emailListId: list.id,
      scheduledAt: future,
    })
    expect(campaign.status).toBe('scheduled')

    const paused = await pauseCampaign(campaign.id)
    expect(paused?.status).toBe('paused')

    const resumed = await resumeCampaign(campaign.id, { dispatch: false })
    expect(resumed.ok).toBe(true)
    expect(resumed.status).toBe('scheduled')
    expect(resumed.scheduledAt).toMatch(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/)
    expect(resumed.scheduledAt).not.toEndWith('Z')

    // Pausing a draft campaign throws
    const draft = await campaigns.create({ name: 'Draft', subject: 'Hi', template: 't', emailListId: list.id })
    await expect(pauseCampaign(draft.id)).rejects.toThrow(/cannot be paused/)
  })

  test('recordCampaignOpen, recordCampaignClick, and campaignStats compute unique vs total engagement rates', async () => {
    const list = await lists.create({ name: 'Stats', slug: 'stats' })
    const campaign = await campaigns.create({ name: 'Stats Test', subject: 'Hi', template: 't', emailListId: list.id })
    const now = sqlDateTime()

    const sends = [
      { recipient: 'a@example.com', status: 'delivered', sent_at: now, delivered_at: now },
      { recipient: 'b@example.com', status: 'delivered', sent_at: now, delivered_at: now },
      { recipient: 'c@example.com', status: 'delivered', sent_at: now, delivered_at: now },
      { recipient: 'd@example.com', status: 'delivered', sent_at: now, delivered_at: now },
      { recipient: 'e@example.com', status: 'bounced', sent_at: now, delivered_at: null },
      { recipient: 'f@example.com', status: 'complained', sent_at: now, delivered_at: null },
    ]
    for (let i = 0; i < sends.length; i++) {
      await db.insertInto('campaign_sends').values({
        uuid: crypto.randomUUID(),
        campaign_id: campaign.id,
        recipient: sends[i]!.recipient,
        status: sends[i]!.status,
        channel: 'email',
        idempotency_key: `key-${campaign.id}-${i}`,
        sent_at: sends[i]!.sent_at,
        delivered_at: sends[i]!.delivered_at,
        metadata: i === 3 ? JSON.stringify({ unsubscribed: true }) : JSON.stringify({}),
        created_at: now,
        updated_at: now,
      } as never).execute()
    }

    // Recipient A opens twice and clicks twice; Recipient B opens once and clicks once
    const open1 = await recordCampaignOpen({ campaignId: campaign.id, recipient: 'A@Example.com' })
    const open2 = await recordCampaignOpen({ campaignId: campaign.id, recipient: 'a@example.com' })
    const open3 = await recordCampaignOpen({ campaignId: campaign.id, recipient: 'b@example.com' })
    expect(open1).toMatchObject({ ok: true, firstOpen: true, openCount: 1 })
    expect(open2).toMatchObject({ ok: true, firstOpen: false, openCount: 2 })
    expect(open3).toMatchObject({ ok: true, firstOpen: true, openCount: 1 })

    const click1 = await recordCampaignClick({ campaignId: campaign.id, recipient: 'a@example.com', url: 'https://stacksjs.com' })
    const click2 = await recordCampaignClick({ campaignId: campaign.id, recipient: 'a@example.com', url: 'https://stacksjs.com/docs' })
    expect(click1).toMatchObject({ ok: true, firstClick: true, clickCount: 1 })
    expect(click2).toMatchObject({ ok: true, firstClick: false, clickCount: 2 })

    const stats = await campaignStats(campaign.id)
    expect(stats).toEqual({
      sent: 6,
      delivered: 4,
      opens: 3,
      uniqueOpens: 2,
      clicks: 2,
      uniqueClicks: 1,
      openRate: 0.5,
      clickRate: 0.25,
      bounces: 1,
      complaints: 1,
      unsubscribes: 1,
    })
  })
})

test('audience tag edits retain source and exclusion filters until explicitly cleared', async () => {
  const list = await lists.create({ name: 'Readers', slug: 'readers' })
  const reader = await subscribe('reader@example.com', { list: list.id })
  const campaign = await campaigns.create({
    name: 'Readers', subject: 'Hi', template: 'hi', emailListId: list.id,
    segment: { sources: ['api'] }, excludeTags: ['staff'],
  })
  const subscriberMetadata = { [reader.email]: { tags: ['new', 'staff'] } }

  await campaigns.update(campaign.id, { tags: ['new'] })
  expect(await campaigns.recipients(campaign.id, { subscriberMetadata })).toHaveLength(0)
  await campaigns.update(campaign.id, { excludeTags: [] })
  expect(await campaigns.recipients(campaign.id, { subscriberMetadata })).toHaveLength(1)
  expect(await campaigns.recipients(campaign.id)).toHaveLength(0)
})

test('a damaged segment never expands a targeted campaign to the entire list', async () => {
  const list = await lists.create({ name: 'Weekly', slug: 'weekly' })
  await subscribe('reader@example.com', { list: list.id })
  expect(await resolveCampaignRecipients({ email_list_id: list.id, segment_definition: '{}' })).toHaveLength(1)
  for (const segment of [
    '{"tags":', '[]', 'null', '{"excludeListIds":["7"]}', '{"excludeListIds":[1,0]}',
    '{"subscribedAfter":"invalid"}', '{"subscribedBefore":123}', '{"tags":null}', '{"excludeTags":[" "]}',
    '{"sources":["api",7]}', '{"tagsMatch":"some"}', '{"excludeListId":7}', '{"attributeLogic":false}',
    '{"attributes":[null]}', '{"attributes":[{"field":"age","op":"gt","value":"21"}]}',
    '{"attributes":[{"field":"plan","op":"notIn","value":"staff"}]}',
    '{"attributes":[{"field":"plan","op":"neq"}]}', '{"attributes":[{"field":"","op":"notExists"}]}',
  ]) {
    await expect(resolveCampaignRecipients({ email_list_id: list.id, segment_definition: segment })).rejects.toThrow('segment')
  }
})

test('global pending status blocks legacy active memberships until confirmation', async () => {
  const reader = await subscribe('reader@example.com')
  await db.updateTable('subscribers').set({ status: 'pending' }).where('id', '=', reader.subscriberId).execute()
  expect(await resolveCampaignRecipients(reader.listId)).toHaveLength(0)
})

test('provider reports affect only the named recipient and campaign of a batch', async () => {
  for (const [index, recipient] of ['Ada@example.com', 'other@example.com', 'ada@example.com'].entries()) {
    await db.insertInto('campaign_sends').values({
      campaign_id: index === 2 ? 2 : 1, recipient, provider_message_id: 'shared', status: 'sent', idempotency_key: String(index),
    } as never).execute()
  }
  await recordComplaint('ada@example.com', { campaignId: 1, providerMessageId: 'shared', reason: 'spam' })
  expect(await campaignStats(1)).toMatchObject({ complaints: 1 })
  expect(await campaignStats(2)).toMatchObject({ complaints: 0 })
  await recordBounce('OTHER@example.com', { type: 'hard', campaignId: 1 })
  expect(await campaignStats(1)).toMatchObject({ bounces: 1, complaints: 1 })
})

test('editing or clearing variants preserves unrelated channel settings', async () => {
  const list = await lists.create({ name: 'Weekly', slug: 'weekly' })
  const campaign = await campaigns.create({ name: 'Weekly', subject: 'Hi', template: 'hi', emailListId: list.id })
  await db.updateTable('campaigns').set({ channel_settings: '{"tracking":false}' } as never).where('id', '=', campaign.id).execute()
  const updated = await campaigns.update(campaign.id, { variants: [{ name: 'a', allocation: 1 }] })
  expect(JSON.parse(updated!.channel_settings!)).toMatchObject({ tracking: false, variants: [{ id: 'a' }] })
  const cleared = await campaigns.update(campaign.id, { variants: [] })
  expect(JSON.parse(cleared!.channel_settings!)).toEqual({ tracking: false })
})
