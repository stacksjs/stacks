import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const DB_PATH = join(tmpdir(), `stacks-newsletter-sec-conc-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'testing'

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig, sqlDateTime } = await import('@stacksjs/database')
const {
  allocateDeliveryVariant,
  assignCampaignVariant,
  campaigns,
  confirm,
  InMemoryBounceCounterStore,
  ingestNewsletterWebhook,
  lists,
  recordCampaignClick,
  recordCampaignOpen,
  resolveCampaignRecipients,
  subscribe,
  verifyMailgunWebhookSignature,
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
      // ignore
    }
  }
})

describe('newsletter security: confirm() legacy UUID opt-in', () => {
  test('disables non-expiring legacy UUID fallback by default and requires { allowLegacyUuid: true }', async () => {
    await lists.create({ name: 'DOI', slug: 'doi', doubleOptIn: true })
    const sub = await subscribe('legacy@example.com', { list: 'doi', confirmation: 'list' })
    expect(sub.pending).toBe(true)

    // Default confirm() rejects raw legacy UUID
    expect(await confirm(sub.token)).toEqual({ ok: false })

    // Explicit opt-in succeeds
    const res = await confirm(sub.token, { allowLegacyUuid: true })
    expect(res.ok).toBe(true)
    expect(res.email).toBe('legacy@example.com')
  })
})

describe('newsletter concurrency & validation: opens/clicks, URLs, variants & batched recipient lookup', () => {
  test('concurrent recordCampaignOpen + recordCampaignClick do not clobber metadata; validates URLs and caps clickedUrls at 50', async () => {
    const list = await lists.create({ name: 'Clicks', slug: 'clicks' })
    const campaign = await campaigns.create({ name: 'Concurrent', subject: 'Hi', template: 't', emailListId: list.id })
    const now = sqlDateTime()

    await db.insertInto('campaign_sends').values({
      uuid: crypto.randomUUID(),
      campaign_id: campaign.id,
      recipient: 'race@example.com',
      status: 'delivered',
      channel: 'email',
      idempotency_key: 'race-1',
      sent_at: now,
      delivered_at: now,
      metadata: JSON.stringify({}),
      created_at: now,
      updated_at: now,
    } as never).execute()

    // Fire concurrent opens and clicks on the same row
    await Promise.all([
      recordCampaignOpen({ campaignId: campaign.id, recipient: 'race@example.com' }),
      recordCampaignClick({ campaignId: campaign.id, recipient: 'race@example.com', url: 'https://stacksjs.com/a' }),
      recordCampaignOpen({ campaignId: campaign.id, recipient: 'race@example.com' }),
      recordCampaignClick({ campaignId: campaign.id, recipient: 'race@example.com', url: 'https://stacksjs.com/b' }),
    ])

    const row = await db.selectFrom('campaign_sends').select(['opened_at', 'clicked_at', 'metadata']).where('campaign_id', '=', campaign.id).executeTakeFirst() as { opened_at: string | null, clicked_at: string | null, metadata: string }
    const meta = JSON.parse(row.metadata)
    expect(row.opened_at).toBeTruthy()
    expect(row.clicked_at).toBeTruthy()
    expect(meta.openCount).toBe(2)
    expect(meta.clickCount).toBe(2)
    expect(meta.clickedUrls).toHaveLength(2)

    // Invalid / non-http(s) / oversized URLs rejected
    await expect(recordCampaignClick({ campaignId: campaign.id, recipient: 'race@example.com', url: 'javascript:alert(1)' })).rejects.toThrow()
    await expect(recordCampaignClick({ campaignId: campaign.id, recipient: 'race@example.com', url: 'data:text/html,<script>' })).rejects.toThrow()
    await expect(recordCampaignClick({ campaignId: campaign.id, recipient: 'race@example.com', url: `https://stacksjs.com/${'a'.repeat(2050)}` })).rejects.toThrow()

    // clickedUrls capped at 50 entries
    for (let i = 0; i < 55; i++) {
      await recordCampaignClick({ campaignId: campaign.id, recipient: 'race@example.com', url: `https://stacksjs.com/link/${i}` })
    }
    const cappedRow = await db.selectFrom('campaign_sends').select(['metadata']).where('campaign_id', '=', campaign.id).executeTakeFirst() as { metadata: string }
    const cappedMeta = JSON.parse(cappedRow.metadata)
    expect(cappedMeta.clickedUrls).toHaveLength(50)
    expect(cappedMeta.clickedUrls[49]).toBe('https://stacksjs.com/link/54')
  })

  test('rejects duplicate variant IDs and never selects a 0-allocation variant on floating-point rounding', () => {
    expect(() => assignCampaignVariant(1, 'a@example.com', [
      { id: 'dup', name: 'A', allocation: 50 },
      { id: 'dup', name: 'B', allocation: 50 },
    ])).toThrow(/Duplicate campaign variant id/)

    const variants = [
      { id: 'v1', allocation: 0.1 },
      { id: 'v2', allocation: 0.2 },
      { id: 'zero', allocation: 0 },
    ]
    for (let i = 0; i < 500; i++) {
      const chosen = allocateDeliveryVariant(`user-${i}@example.com`, variants)
      expect(chosen.id).not.toBe('zero')
    }
  })

  test('resolveCampaignRecipients batches subscriber lookups cleanly across many recipients', async () => {
    const list = await lists.create({ name: 'Large', slug: 'large' })
    for (let i = 0; i < 30; i++)
      await subscribe(`batch${i}@example.com`, { list: 'large' })

    const resolved = await resolveCampaignRecipients(list.id)
    expect(resolved).toHaveLength(30)
  })
})

describe('newsletter security: bounded bounce counter store & webhook signature verification', () => {
  test('InMemoryBounceCounterStore enforces maxEntries cap and 24h TTL eviction', () => {
    let clock = 10_000
    const store = new InMemoryBounceCounterStore({ maxEntries: 3, ttlMs: 1000, now: () => clock })

    expect(store.increment('a@x.com')).toBe(1)
    expect(store.increment('b@x.com')).toBe(1)
    expect(store.increment('c@x.com')).toBe(1)
    expect(store.size).toBe(3)

    // Exceeding maxEntries evicts oldest
    expect(store.increment('d@x.com')).toBe(1)
    expect(store.size).toBe(3)
    expect(store.get('a@x.com')).toBe(0)

    // After TTL expires, counts reset to 0
    clock += 1000
    expect(store.get('d@x.com')).toBe(0)
    expect(store.increment('d@x.com')).toBe(1)
  })

  test('ingestNewsletterWebhook supports verifySignature and built-in Mailgun/HMAC signingSecret verification', async () => {
    await lists.create({ name: 'Hooks', slug: 'hooks' })
    await subscribe('victim@example.com', { list: 'hooks' })

    const secret = 'mg-signing-key-32-bytes'
    const nowSec = 1_700_000_000
    const token = 'tok-abc-123'
    const validSig = createHmac('sha256', secret).update(`${nowSec}${token}`).digest('hex')

    const mailgunPayload = {
      signature: { timestamp: String(nowSec), token, signature: validSig },
      'event-data': {
        event: 'failed',
        severity: 'permanent',
        recipient: 'victim@example.com',
        timestamp: nowSec,
      },
    }

    expect(verifyMailgunWebhookSignature(mailgunPayload, secret, { nowMs: nowSec * 1000 })).toBe(true)
    expect(verifyMailgunWebhookSignature(mailgunPayload, 'wrong-key', { nowMs: nowSec * 1000 })).toBe(false)
    // Stale replay beyond tolerance rejected
    expect(verifyMailgunWebhookSignature(mailgunPayload, secret, { nowMs: (nowSec + 1000) * 1000, toleranceSeconds: 300 })).toBe(false)

    // Forged signature rejects BEFORE mutating subscriber state
    await expect(ingestNewsletterWebhook('mailgun', mailgunPayload, {
      signingSecret: 'wrong-key',
      nowMs: nowSec * 1000,
    })).rejects.toThrow(/Invalid mailgun webhook signature/)

    const stillActive = await db.selectFrom('subscribers').select(['status']).where('email', '=', 'victim@example.com').executeTakeFirst() as { status: string }
    expect(stillActive.status).toBe('subscribed')

    // Custom verifySignature returning false blocks ingestion
    await expect(ingestNewsletterWebhook('mailgun', mailgunPayload, {
      verifySignature: () => false,
    })).rejects.toThrow(/Invalid mailgun webhook signature/)

    // Valid signature ingests and marks bounced
    const ok = await ingestNewsletterWebhook('mailgun', mailgunPayload, {
      signingSecret: secret,
      nowMs: nowSec * 1000,
    })
    expect(ok.bounces).toBe(1)
    const bounced = await db.selectFrom('subscribers').select(['status']).where('email', '=', 'victim@example.com').executeTakeFirst() as { status: string }
    expect(bounced.status).toBe('bounced')
  })
})
