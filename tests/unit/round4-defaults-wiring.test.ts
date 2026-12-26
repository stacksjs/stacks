import type { EnhancedRequest } from '@stacksjs/bun-router'
import { Database } from 'bun:sqlite'
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn, setSystemTime } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

// Isolate all database-backed tests in this file onto a dedicated temp SQLite file
// BEFORE importing any framework database/ORM modules.
const TEST_DB_PATH = join(tmpdir(), `stacks-round4-defaults-${process.pid}-${Date.now()}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = TEST_DB_PATH
process.env.APP_ENV = 'testing'

const { default: ImpersonationStatusAction } = await import('../../storage/framework/defaults/app/Actions/Auth/ImpersonationStatusAction')
const { default: StopImpersonationAction } = await import('../../storage/framework/defaults/app/Actions/Auth/StopImpersonationAction')
const { resetFormDraftStore } = await import('../../storage/framework/defaults/app/Actions/Forms/draft-store')
const { default: FormDraftResumeAction } = await import('../../storage/framework/defaults/app/Actions/Forms/FormDraftResumeAction')
const { default: FormDraftSaveAction } = await import('../../storage/framework/defaults/app/Actions/Forms/FormDraftSaveAction')
const { default: NewsletterWebhookAction } = await import('../../storage/framework/defaults/app/Actions/Newsletter/NewsletterWebhookAction')
const { default: PruneAnalyticsEventsJob } = await import('../../storage/framework/defaults/app/Jobs/Analytics/PruneAnalyticsEventsJob')
const { default: RollupDailyAnalyticsJob } = await import('../../storage/framework/defaults/app/Jobs/Analytics/RollupDailyAnalyticsJob')
const { default: DispatchAbandonedCartRecoveryJob } = await import('../../storage/framework/defaults/app/Jobs/Commerce/DispatchAbandonedCartRecoveryJob')
const { default: ReleaseExpiredHoldsJob } = await import('../../storage/framework/defaults/app/Jobs/Commerce/ReleaseExpiredHoldsJob')
const { default: RelayOutboxJob } = await import('../../storage/framework/defaults/app/Jobs/Database/RelayOutboxJob')
const { default: PublishScheduledPagesJob } = await import('../../storage/framework/defaults/app/Jobs/PublishScheduledPagesJob')
const { default: SendCampaignJob } = await import('../../storage/framework/defaults/app/Jobs/SendCampaignJob')
const { default: SendNotificationJob } = await import('../../storage/framework/defaults/app/Jobs/SendNotificationJob')
const { default: ResumeSleepingWorkflowsJob } = await import('../../storage/framework/defaults/app/Jobs/Workflows/ResumeSleepingWorkflowsJob')
const { default: middlewareAliases } = await import('../../storage/framework/defaults/app/Middleware')
const { default: AuthMiddleware } = await import('../../storage/framework/defaults/app/Middleware/Auth')
const {
  default: ResolveTenantMiddleware,
  extractSubdomainTenant,
  resolveTenantId,
  withTenantContext,
} = await import('../../storage/framework/defaults/app/Middleware/ResolveTenant')
const { default: defaultScheduler } = await import('../../storage/framework/defaults/app/Scheduler')

const analyticsModule = await import('@stacksjs/analytics')
const {
  createRememberToken,
  DatabaseRememberTokenStore,
  getDefaultRememberTokenStore,
  IMPERSONATION_HEADER,
  MemoryRememberTokenStore,
  REMEMBER_COOKIE_NAME,
  setDefaultRememberTokenStore,
} = await import('@stacksjs/auth')
const { Auth } = await import('@stacksjs/auth/authentication')
const cmsModule = await import('@stacksjs/cms')
const { createMemoryInventoryHoldStore, reserveInventory } = await import('@stacksjs/commerce')
const { acquireDbConfigLock, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
const { db, Outbox } = await import('@stacksjs/database/runtime')
const { Mail } = await import('@stacksjs/email')
const formsModule = await import('@stacksjs/forms')
const newsletterModule = await import('@stacksjs/newsletter')
const { Notification } = await import('@stacksjs/notifications')
const { Tenancy } = await import('@stacksjs/orm')
const { defineWorkflow, MemoryWorkflowStore, Workflow } = await import('@stacksjs/queue')
const { resolveJobFile } = await import('../../storage/framework/core/queue/src/job')
const { enhanceRequest, route, runWithRequest } = await import('@stacksjs/router')
const { schedule } = await import('@stacksjs/scheduler')

const REPO_ROOT = resolve(import.meta.dir, '../..')

function makeEnhancedRequest(url: string, init?: RequestInit): EnhancedRequest {
  return enhanceRequest(new Request(url, init) as EnhancedRequest)
}

async function seedCoreTestTables(): Promise<void> {
  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid VARCHAR(255),
      name VARCHAR(255) NOT NULL,
      email VARCHAR(255) NOT NULL UNIQUE,
      password VARCHAR(255) NOT NULL DEFAULT '',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()

  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS email_lists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid VARCHAR(255),
      name VARCHAR(255) NOT NULL,
      slug VARCHAR(255) NOT NULL UNIQUE,
      status VARCHAR(32) NOT NULL DEFAULT 'active',
      double_opt_in INTEGER NOT NULL DEFAULT 0,
      is_public INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()

  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS subscribers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid VARCHAR(255),
      email VARCHAR(255) NOT NULL UNIQUE,
      status VARCHAR(32) NOT NULL DEFAULT 'subscribed',
      source VARCHAR(255),
      tags TEXT,
      attributes TEXT,
      metadata TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()

  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS email_list_subscribers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid VARCHAR(255) NOT NULL,
      email_list_id INTEGER NOT NULL,
      subscriber_id INTEGER NOT NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'subscribed',
      source VARCHAR(255),
      tags TEXT,
      attributes TEXT,
      metadata TEXT,
      subscribed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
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
      from_name VARCHAR(255),
      from_address VARCHAR(255),
      email_list_id INTEGER,
      scheduled_at TIMESTAMP,
      sent_at TIMESTAMP,
      sent_count INTEGER NOT NULL DEFAULT 0,
      segment_definition TEXT,
      channel_settings TEXT,
      experiment_metric VARCHAR(64),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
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
      recipient VARCHAR(255) NOT NULL DEFAULT '',
      idempotency_key VARCHAR(255) NOT NULL DEFAULT '',
      provider_message_id VARCHAR(255),
      error TEXT,
      sent_at TIMESTAMP,
      opened_at TIMESTAMP,
      clicked_at TIMESTAMP,
      delivered_at TIMESTAMP,
      failed_at TIMESTAMP,
      metadata TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()

  // Apply our default remember_tokens & auth_impersonations migrations into the test DB
  const migrationsDir = join(REPO_ROOT, 'storage/framework/defaults/database/migrations')
  for (const file of [
    '0000000201-create-remember_tokens-table.sql',
    '0000000207-create-auth_impersonations-table.sql',
  ]) {
    const sql = readFileSync(join(migrationsDir, file), 'utf8')
    for (const stmt of sql.split(';').map(s => s.trim()).filter(Boolean)) {
      await db.unsafe(stmt).execute()
    }
  }
}

async function forceTestDbConfig(): Promise<void> {
  const release = await acquireDbConfigLock()
  try {
    await ensureDatabaseConfigLoaded()
    initializeDbConfig({
      app: { env: 'testing' },
      database: {
        default: 'sqlite',
        connections: { sqlite: { database: TEST_DB_PATH, prefix: '' } },
      },
    })
  }
  finally {
    release()
  }
}

describe('Round 4 default jobs, actions, middleware, routes, and migrations', () => {
  beforeAll(async () => {
    await forceTestDbConfig()
    await seedCoreTestTables()
  })

  afterEach(() => {
    Notification.restore()
    Tenancy.clear()
    resetFormDraftStore()
  })

  afterAll(() => {
    try {
      if (existsSync(TEST_DB_PATH))
        unlinkSync(TEST_DB_PATH)
    }
    catch { /* ignore cleanup errors */ }
  })

  // -------------------------------------------------------------------------
  // 1. SendNotificationJob
  // -------------------------------------------------------------------------
  describe('SendNotificationJob', () => {
    it('resolves via resolveJobFile("SendNotificationJob")', async () => {
      const resolved = await resolveJobFile('SendNotificationJob')
      expect(resolved).toBeTruthy()
      expect(resolved!).toContain('defaults/app/Jobs/SendNotificationJob.ts')
    })

    it('delivers queued notification payloads immediately without re-queueing', async () => {
      Notification.fake()

      const result = await SendNotificationJob.handle!({
        recipient: { userId: 42, email: 'alice@example.test', locale: 'en' },
        payload: {
          subject: 'Welcome',
          body: 'Your account is ready.',
          shouldQueue: true,
        },
        channels: ['email', 'database'],
        options: { ignorePreferences: true },
      })

      expect(result).toMatchObject({
        delivered: 2,
        failed: 0,
        channels: ['email', 'database'],
      })

      const recorded = Notification.sentNotifications()
      expect(recorded).toHaveLength(1)
      expect(recorded[0]!.queued).toBe(false)
      expect(recorded[0]!.channels).toEqual(['email', 'database'])
      expect(recorded[0]!.payload.subject).toBe('Welcome')
    })

    it('throws when recipient or payload is missing', async () => {
      await expect(SendNotificationJob.handle!({} as any)).rejects.toThrow('payload.recipient and payload.payload are required')
    })

    it('throws when a notification channel fails so the queue worker retries', async () => {
      await expect(SendNotificationJob.handle!({
        recipient: { userId: 99 },
        payload: { subject: 'Alert', body: 'Hello' },
        channels: ['email'],
        options: { ignorePreferences: true },
      })).rejects.toThrow('delivery failed')
    })
  })

  // -------------------------------------------------------------------------
  // 2. Impersonation endpoints for <ImpersonationBanner />
  // -------------------------------------------------------------------------
  describe('ImpersonationStatusAction & StopImpersonationAction', () => {
    it('registers GET /api/auth/impersonation/status and POST /api/auth/impersonation/stop in defaults/routes/auth.ts', () => {
      const authRoutes = readFileSync(join(REPO_ROOT, 'storage/framework/defaults/routes/auth.ts'), 'utf8')
      // `auth:enrolling`: support can stop viewing an account that still has
      // a second factor to enroll (stacksjs/stacks#3601).
      expect(authRoutes).toContain("route.get('/api/auth/impersonation/status', 'Actions/Auth/ImpersonationStatusAction').middleware('auth:changing-password')")
      expect(authRoutes).toContain("route.post('/api/auth/impersonation/stop', 'Actions/Auth/StopImpersonationAction').middleware('auth:changing-password')")
    })

    it('returns 401 when unauthenticated', async () => {
      const req = { user: async () => null } as any
      const statusRes = await ImpersonationStatusAction.handle(req)
      const stopRes = await StopImpersonationAction.handle(req)
      expect(statusRes.status).toBe(401)
      expect(stopRes.status).toBe(401)
    })

    it('reports active impersonation state and ends the session cleanly', async () => {
      // Seed operator (#10) and subject (#25) in real SQLite users table
      await db.unsafe(
        `INSERT OR REPLACE INTO users (id, name, email, password) VALUES (10, 'Admin Op', 'admin@example.test', 'x'), (25, 'Customer', 'customer@example.test', 'x')`,
      ).execute()

      const credential = `stacks_imp_${'a'.repeat(80)}`
      const credHash = createHash('sha256').update(credential).digest('hex')
      const expiresAt = Date.now() + 60_000

      await db.unsafe(
        `INSERT OR REPLACE INTO auth_impersonations (id, credential_hash, actor_id, actor_session_id, subject_id, reason, expires_at, ended_at)
         VALUES ('imp-session-1', ?, 10, 'sess-10', 25, 'Investigating billing invoice mismatch', ?, NULL)`,
        [credHash, expiresAt],
      ).execute()

      const statusReq = makeEnhancedRequest('https://app.example.test/api/auth/impersonation/status', {
        headers: { [IMPERSONATION_HEADER]: credential },
      })
      ;(statusReq as any).user = async () => ({ id: 10, email: 'admin@example.test' })

      const statusRes = await runWithRequest(statusReq, () => ImpersonationStatusAction.handle(statusReq as any))
      expect(statusRes.status).toBe(200)
      const statusBody = await statusRes.json() as Record<string, unknown>
      expect(statusBody).toMatchObject({
        active: true,
        sessionId: 'imp-session-1',
        subjectId: 25,
        subject: 'customer@example.test',
        actorId: 10,
        actor: 'admin@example.test',
        reason: 'Investigating billing invoice mismatch',
      })

      // Non-actor cannot stop another operator's impersonation session
      const otherReq = makeEnhancedRequest('https://app.example.test/api/auth/impersonation/stop', {
        method: 'POST',
        headers: { [IMPERSONATION_HEADER]: credential },
      })
      ;(otherReq as any).user = async () => ({ id: 99, email: 'other@example.test' })
      const forbiddenRes = await runWithRequest(otherReq, () => StopImpersonationAction.handle(otherReq as any))
      expect(forbiddenRes.status).toBe(403)

      // Initiating operator ends the session
      const stopReq = makeEnhancedRequest('https://app.example.test/api/auth/impersonation/stop', {
        method: 'POST',
        headers: { [IMPERSONATION_HEADER]: credential },
      })
      ;(stopReq as any).user = async () => ({ id: 10, email: 'admin@example.test' })

      const stopRes = await runWithRequest(stopReq, () => StopImpersonationAction.handle(stopReq as any))
      expect(stopRes.status).toBe(200)
      const stopBody = await stopRes.json() as Record<string, unknown>
      expect(stopBody).toEqual({
        active: false,
        ended: true,
        sessionId: 'imp-session-1',
      })
      expect(stopRes.headers.get('set-cookie')).toContain('stacks_impersonation=; Path=/; Max-Age=0')

      // Status now reports inactive
      const afterRes = await runWithRequest(statusReq, () => ImpersonationStatusAction.handle(statusReq as any))
      const afterBody = await afterRes.json() as Record<string, unknown>
      expect(afterBody).toEqual({ active: false })
    })
  })

  // -------------------------------------------------------------------------
  // 3. SendCampaignJob & PublishScheduledPagesJob
  // -------------------------------------------------------------------------
  describe('SendCampaignJob', () => {
    it('skips paused campaigns immediately', async () => {
      await db.unsafe(`INSERT OR REPLACE INTO email_lists (id, uuid, name, slug, status) VALUES (1, 'list-1', 'Main', 'main', 'active')`).execute()
      await db.unsafe(
        `INSERT OR REPLACE INTO campaigns (id, uuid, name, status, subject, template, email_list_id)
         VALUES (7, 'camp-7', 'Paused Campaign', 'paused', 'Hello', '<p>Hi</p>', 1)`,
      ).execute()

      const res = await SendCampaignJob.handle!({ campaignId: 7 })
      expect(res).toEqual({ sent: 0, skipped: true })
    })

    it('uses campaigns.recipients() honoring segments and A/B variants, and stops when paused mid-send', async () => {
      route.get('/api/email/unsubscribe', () => new Response('ok')).name('email.unsubscribe')

      await db.unsafe(`INSERT OR REPLACE INTO email_lists (id, uuid, name, slug, status) VALUES (5, 'list-5', 'VIP List', 'vip-list', 'active')`).execute()
      await db.unsafe(
        `INSERT OR REPLACE INTO subscribers (id, uuid, email, status, tags) VALUES
          (101, 'sub-101', 'vip1@example.test', 'subscribed', '["vip"]'),
          (102, 'sub-102', 'vip2@example.test', 'subscribed', '["vip"]'),
          (103, 'sub-103', 'free@example.test', 'subscribed', '["free"]')`,
      ).execute()
      await db.unsafe(
        `INSERT OR REPLACE INTO email_list_subscribers (id, uuid, email_list_id, subscriber_id, status) VALUES
          (201, 'piv-101', 5, 101, 'subscribed'),
          (202, 'piv-102', 5, 102, 'subscribed'),
          (203, 'piv-103', 5, 103, 'subscribed')`,
      ).execute()
      await db.unsafe(`DELETE FROM campaign_sends WHERE campaign_id = 42`).execute()

      const segmentDef = JSON.stringify({ tags: ['vip'] })
      const channelSettings = JSON.stringify({
        variants: [
          { id: 'A', name: 'Variant A', subject: 'VIP Subject A', template: '<p>VIP HTML A</p>', allocation: 50 },
          { id: 'B', name: 'Variant B', subject: 'VIP Subject B', template: '<p>VIP HTML B</p>', allocation: 50 },
        ],
      })
      await db.unsafe(
        `INSERT OR REPLACE INTO campaigns (id, uuid, name, status, subject, template, email_list_id, segment_definition, channel_settings)
         VALUES (42, 'camp-42', 'VIP A/B Blast', 'sending', 'Fallback Subject', '<p>Fallback</p>', 5, ?, ?)`,
        [segmentDef, channelSettings],
      ).execute()

      const sentEmails: Array<{ to: string[], subject: string, html: string }> = []
      const recipientsSpy = spyOn(newsletterModule.campaigns, 'recipients')
      const mailSendSpy = spyOn(Mail.prototype, 'send').mockImplementation(async (msg: any) => {
        sentEmails.push({ to: msg.to, subject: msg.subject, html: msg.html })
        // Pause the campaign after the first chunk so the second chunk stops cleanly
        await db.unsafe(`UPDATE campaigns SET status = 'paused' WHERE id = 42`).execute()
        return { success: true, provider: 'log', messageId: `msg-${sentEmails.length}` }
      })

      try {
        const res = await SendCampaignJob.handle!({ campaignId: 42, chunkSize: 1 })
        expect(recipientsSpy).toHaveBeenCalledWith(42)
        expect(res).toEqual({ sent: 1, failed: 0, stopped: true })
        // Only VIP segment recipients are eligible (free@example.test excluded),
        // and pausing after chunk 1 stopped before sending the second VIP recipient.
        expect(sentEmails).toHaveLength(1)
        expect(['vip1@example.test', 'vip2@example.test']).toContain(sentEmails[0]!.to[0])
        expect(['VIP Subject A', 'VIP Subject B']).toContain(sentEmails[0]!.subject)
        expect(['<p>VIP HTML A</p>', '<p>VIP HTML B</p>']).toContain(sentEmails[0]!.html)

        // Verify campaign stayed 'paused' and was NOT flipped to 'sent'
        const row = await db.selectFrom('campaigns').select(['status']).where('id', '=', 42).executeTakeFirst() as { status: string }
        expect(row.status).toBe('paused')
      }
      finally {
        recipientsSpy.mockRestore()
        mailSendSpy.mockRestore()
      }
    })

    it('fails a campaign none of whose mail went out, and a dry run neither sends nor completes it', async () => {
      route.get('/api/email/unsubscribe', () => new Response('ok')).name('email.unsubscribe')
      await db.unsafe(`INSERT OR REPLACE INTO email_lists (id, uuid, name, slug, status) VALUES (6, 'list-6', 'All', 'all', 'active')`).execute()
      await db.unsafe(`INSERT OR REPLACE INTO subscribers (id, uuid, email, status) VALUES (111, 'sub-111', 'a@example.test', 'subscribed'), (112, 'sub-112', 'b@example.test', 'subscribed')`).execute()
      await db.unsafe(`INSERT OR REPLACE INTO email_list_subscribers (id, uuid, email_list_id, subscriber_id, status) VALUES (211, 'piv-111', 6, 111, 'subscribed'), (212, 'piv-112', 6, 112, 'subscribed')`).execute()
      await db.unsafe(`DELETE FROM campaign_sends WHERE campaign_id = 43`).execute()
      await db.unsafe(
        `INSERT OR REPLACE INTO campaigns (id, uuid, name, status, subject, template, email_list_id)
         VALUES (43, 'camp-43', 'Blast', 'sending', 'Hello', '<p>Hi</p>', 6)`,
      ).execute()
      const campaign = async () => await db.selectFrom('campaigns').selectAll().where('id', '=', 43).executeTakeFirst() as any
      const sends = async () => await db.selectFrom('campaign_sends').selectAll().where('campaign_id', '=', 43).execute() as any[]

      let providerUp = false
      const mailSendSpy = spyOn(Mail.prototype, 'send').mockImplementation(async () => providerUp
        ? { success: true, provider: 'log', messageId: 'msg' } as any
        : { success: false, provider: 'log', message: 'provider down' } as any)
      try {
        expect(await SendCampaignJob.handle!({ campaignId: 43, dryRun: true })).toEqual({ sent: 2, failed: 0, dryRun: true })
        expect(mailSendSpy).not.toHaveBeenCalled()
        expect(await sends()).toEqual([])
        expect((await campaign()).status).toBe('draft')

        expect(await SendCampaignJob.handle!({ campaignId: 43 })).toEqual({ sent: 0, failed: 2 })
        expect((await campaign()).status).toBe('failed')
        expect((await campaign()).sent_at).toBeNull()

        // `failed` can be queued again, and the same recipients are retried.
        providerUp = true
        expect(await SendCampaignJob.handle!({ campaignId: 43 })).toEqual({ sent: 2, failed: 0 })
        expect((await campaign()).status).toBe('sent')
        expect((await sends()).map(row => [row.status, row.error])).toEqual([['sent', null], ['sent', null]])
      }
      finally {
        mailSendSpy.mockRestore()
      }
    })
  })

  describe('PublishScheduledPagesJob', () => {
    it('calls publishDueContent() to publish both pages and posts', async () => {
      const spy = spyOn(cmsModule, 'publishDueContent').mockResolvedValue({
        pages: 2,
        posts: 3,
        total: 5,
      })

      try {
        const res = await PublishScheduledPagesJob.handle!()
        expect(spy).toHaveBeenCalledTimes(1)
        expect(res).toEqual({ pages: 2, posts: 3, total: 5 })
      }
      finally {
        spy.mockRestore()
      }
    })
  })

  // -------------------------------------------------------------------------
  // 4. Maintenance jobs & Scheduler.ts
  // -------------------------------------------------------------------------
  describe('Default maintenance jobs & Scheduler.ts', () => {
    it('ReleaseExpiredHoldsJob sweeps expired holds', async () => {
      const store = createMemoryInventoryHoldStore({ 1: 10 })
      const t0 = 1_700_000_000_000
      const reserved = await reserveInventory(
        { cartId: 'cart-1', productId: 1, quantity: 3, ttlSeconds: 60 },
        { store, now: t0 },
      )
      expect(reserved.ok).toBe(true)

      const res = await ReleaseExpiredHoldsJob.handle!({ store, now: t0 + 120_000 })
      expect(res.released).toBe(1)
      expect(res.holdIds).toHaveLength(1)
    })

    it('DispatchAbandonedCartRecoveryJob cleanly skips when no secret is configured', async () => {
      const prevCartSecret = process.env.CART_RECOVERY_SECRET
      const prevAppKey = process.env.APP_KEY
      delete process.env.CART_RECOVERY_SECRET
      delete process.env.APP_KEY

      try {
        const res = await DispatchAbandonedCartRecoveryJob.handle!()
        expect(res).toMatchObject({ scanned: 0, dispatched: 0, skipped: true })
      }
      finally {
        if (prevCartSecret !== undefined) process.env.CART_RECOVERY_SECRET = prevCartSecret
        if (prevAppKey !== undefined) process.env.APP_KEY = prevAppKey
      }
    })

    it('ResumeSleepingWorkflowsJob resumes due sleeping workflows', async () => {
      const store = new MemoryWorkflowStore()
      const wf = defineWorkflow({
        name: 'order-followup',
        async handle(ctx, input: { orderId: number }) {
          await ctx.sleep(60_000, 'wait-1m')
          return { sentFor: input.orderId }
        },
      })

      const t0 = 1_700_000_000_000
      const started = await Workflow.start(wf, { orderId: 77 }, { store, now: t0 })
      expect(started.status).toBe('sleeping')

      const res = await ResumeSleepingWorkflowsJob.handle!({
        registry: [wf],
        store,
        now: t0 + 120_000,
      })
      expect(res.resumed).toBe(1)
      expect(res.executions[0]?.status).toBe('completed')
      expect(res.executions[0]?.output).toEqual({ sentFor: 77 })
    })

    it('RollupDailyAnalyticsJob and PruneAnalyticsEventsJob safely no-op when analytics_events table is missing', async () => {
      const rollupSpy = spyOn(analyticsModule, 'rollupDailyAnalytics').mockRejectedValue(
        new Error('SQLITE_ERROR: no such table: analytics_events'),
      )
      const pruneSpy = spyOn(analyticsModule, 'pruneAnalyticsEvents').mockRejectedValue(
        new Error('SQLITE_ERROR: no such table: analytics_events'),
      )

      try {
        const rollupRes = await RollupDailyAnalyticsJob.handle!({ date: '2026-12-01' })
        expect(rollupRes).toMatchObject({ date: '2026-12-01', totalEvents: 0, skipped: true })

        const pruneRes = await PruneAnalyticsEventsJob.handle!({ olderThanDays: 90 })
        expect(pruneRes).toMatchObject({ deleted: 0, skipped: true })
      }
      finally {
        rollupSpy.mockRestore()
        pruneSpy.mockRestore()
      }
    })

    it('RelayOutboxJob relays due pending messages and safely no-ops when outbox_messages is missing', async () => {
      const memDb = new Database(':memory:')
      await Outbox.ensureTable(memDb)
      await Outbox.record({ topic: 'order.created', payload: { id: 500 } }, memDb)

      const delivered: Array<{ topic: string, payload: unknown }> = []
      const res = await RelayOutboxJob.handle!({
        db: memDb,
        handler: (msg) => {
          delivered.push({ topic: msg.topic, payload: msg.payload })
        },
      })
      expect(res).toMatchObject({ claimed: 1, published: 1, failed: 0 })
      expect(delivered).toEqual([{ topic: 'order.created', payload: { id: 500 } }])

      const emptyDb = new Database(':memory:')
      const skipped = await RelayOutboxJob.handle!({ db: emptyDb })
      expect(skipped).toMatchObject({ claimed: 0, published: 0, skipped: true })
    })

    it('Scheduler.ts registers maintenance jobs without throwing and all scheduled jobs resolve on disk', async () => {
      const scheduledNames: string[] = []
      const jobSpy = spyOn(schedule, 'job').mockImplementation((name: any) => {
        scheduledNames.push(String(name))
        const chain: any = {
          hourly: () => chain,
          everyMinute: () => chain,
          everyFiveMinutes: () => chain,
          dailyAt: () => chain,
          setTimeZone: () => chain,
        }
        return chain
      })

      try {
        expect(() => defaultScheduler()).not.toThrow()
        expect(scheduledNames).toContain('PublishScheduledPagesJob')
        expect(scheduledNames).toContain('Database/RelayOutboxJob')
        expect(scheduledNames).toContain('Workflows/ResumeSleepingWorkflowsJob')
        expect(scheduledNames).toContain('Commerce/ReleaseExpiredHoldsJob')
        expect(scheduledNames).toContain('Commerce/DispatchAbandonedCartRecoveryJob')
        expect(scheduledNames).toContain('Analytics/RollupDailyAnalyticsJob')
        expect(scheduledNames).toContain('Analytics/PruneAnalyticsEventsJob')

        for (const name of scheduledNames) {
          const resolved = await resolveJobFile(name)
          expect(resolved, `resolveJobFile(${name})`).toBeTruthy()
        }
      }
      finally {
        jobSpy.mockRestore()
      }
    })
  })

  // -------------------------------------------------------------------------
  // 5. Auth remember-me fallback & ResolveTenant middleware
  // -------------------------------------------------------------------------
  describe('Auth middleware remember-me fallback', () => {
    it('authenticates via remember-me cookie when no bearer/session is present and rotates the token', async () => {
      await db.unsafe(
        `INSERT OR REPLACE INTO users (id, name, email, password) VALUES (55, 'Remembered User', 'remembered@example.test', 'x')`,
      ).execute()

      const previousStore = getDefaultRememberTokenStore()
      const store = new MemoryRememberTokenStore()
      setDefaultRememberTokenStore(store)

      try {
        const created = await createRememberToken(55, { store })
        const req = makeEnhancedRequest('https://app.example.test/dashboard', {
          headers: { cookie: created.cookie },
        })

        await runWithRequest(req, async () => {
          await AuthMiddleware.handle(req)
          expect((req._authenticatedUser as any)?.id).toBe(55)
          expect((await Auth.user() as any)?.email).toBe('remembered@example.test')
          const rotated = (req as any)._responseHeaders?.['Set-Cookie']
          expect(rotated).toEqual([expect.any(String)])
          expect(decodeURIComponent(rotated[0])).toContain(`${REMEMBER_COOKIE_NAME}=55|`)
          // The old token is replaced, and ends shortly.
          expect(store.findBySelector(created.selector)?.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 30_000)
        })

        // A request the page sent alongside the first still carries the old
        // cookie. It is signed in, and leaves the new cookie alone.
        const siblingReq = makeEnhancedRequest('https://app.example.test/dashboard', {
          headers: { cookie: created.cookie },
        })
        await runWithRequest(siblingReq, async () => {
          await AuthMiddleware.handle(siblingReq)
          expect((siblingReq._authenticatedUser as any)?.id).toBe(55)
          expect((siblingReq as any)._responseHeaders?.['Set-Cookie']).toBeUndefined()
        })

        // Replayed later, the old cookie fails with 401 and is cleared
        setSystemTime(new Date(Date.now() + 31_000))
        const replayReq = makeEnhancedRequest('https://app.example.test/dashboard', {
          headers: { cookie: created.cookie },
        })
        await runWithRequest(replayReq, async () => {
          await expect(AuthMiddleware.handle(replayReq)).rejects.toMatchObject({ status: 401 })
          expect((replayReq as any)._responseHeaders?.['Set-Cookie']).toEqual([
            expect.stringContaining(`${REMEMBER_COOKIE_NAME}=; Path=/; Max-Age=0`),
          ])
        })
        setSystemTime()

        // Also verify DatabaseRememberTokenStore works seamlessly against our migrated remember_tokens table
        const dbStore = new DatabaseRememberTokenStore()
        setDefaultRememberTokenStore(dbStore)
        const dbToken = await createRememberToken(55, { store: dbStore })
        const dbReq = makeEnhancedRequest('https://app.example.test/dashboard', {
          headers: { cookie: dbToken.cookie },
        })
        await runWithRequest(dbReq, async () => {
          await AuthMiddleware.handle(dbReq)
          expect((dbReq._authenticatedUser as any)?.id).toBe(55)
          expect((await dbStore.findBySelector(dbToken.selector))?.lastUsedAt).toBeInstanceOf(Date)
        })
      }
      finally {
        setSystemTime()
        setDefaultRememberTokenStore(previousStore)
      }
    })
  })

  describe('ResolveTenant middleware', () => {
    it('registers "tenant" alias in defaults/app/Middleware.ts', () => {
      expect((middlewareAliases as Record<string, string>).tenant).toBe('ResolveTenant')
    })

    it('enforces tenant membership on X-Tenant-ID and falls back to subdomain or user tenant', async () => {
      const spoofedReq = makeEnhancedRequest('https://acme.example.com/orders', {
        headers: { 'host': 'acme.example.com', 'x-tenant-id': 'header-org' },
      })
      ;(spoofedReq as any)._authenticatedUser = { id: 1, tenant_id: 'user-org', team_id: 9 }
      await expect(resolveTenantId(spoofedReq)).rejects.toMatchObject({ status: 403 })

      const validHeaderReq = makeEnhancedRequest('https://acme.example.com/orders', {
        headers: { 'host': 'acme.example.com', 'x-tenant-id': 'user-org' },
      })
      ;(validHeaderReq as any)._authenticatedUser = { id: 1, tenant_id: 'user-org', team_id: 9 }
      expect(await resolveTenantId(validHeaderReq)).toBe('user-org')

      const subdomainReq = makeEnhancedRequest('https://acme.example.com/orders', {
        headers: { host: 'acme.example.com' },
      })
      expect(await resolveTenantId(subdomainReq)).toBe('acme')
      expect(extractSubdomainTenant(makeEnhancedRequest('http://beta.localhost:3000/'))).toBe('beta')
      expect(extractSubdomainTenant(makeEnhancedRequest('https://www.example.com/'))).toBeNull()
      expect(extractSubdomainTenant(makeEnhancedRequest('http://localhost:3000/'))).toBeNull()
      expect(extractSubdomainTenant(makeEnhancedRequest('http://127.0.0.1:3000/'))).toBeNull()

      const userReq = makeEnhancedRequest('https://example.com/orders', {
        headers: { host: 'example.com' },
      })
      ;(userReq as any)._authenticatedUser = { id: 1, team_id: 77 }
      expect(await resolveTenantId(userReq)).toBe(77)
    })

    it('runs downstream handler inside Tenancy.run() via toRouterHandler() and withTenantContext()', async () => {
      const routerHandler = ResolveTenantMiddleware.toRouterHandler()
      const req = makeEnhancedRequest('https://acme.example.com/items', {
        headers: { 'x-tenant-id': 'tenant-xyz' },
      })
      ;(req as any)._authenticatedUser = { id: 1, tenant_id: 'tenant-xyz' }

      let observedTenant: string | number | null = null
      const res = await routerHandler(req, async () => {
        observedTenant = Tenancy.current()
        return Response.json({ tenant: observedTenant })
      })

      expect(observedTenant).toBe('tenant-xyz')
      expect(res?.status).toBe(200)
      expect(Tenancy.current()).toBeNull()

      const ctxValue = await withTenantContext(req, () => Tenancy.current())
      expect(ctxValue).toBe('tenant-xyz')
    })

    it('scopes Tenancy via _contextWrappers in handle() without mutating global Tenancy and rejects missing tenant when required', async () => {
      const req = makeEnhancedRequest('https://example.com/items', {
        headers: { 'x-tenant-id': 'org-42' },
      })
      ;(req as any)._authenticatedUser = { id: 1, tenant_id: 'org-42' }
      await ResolveTenantMiddleware.handle(req)
      expect(Tenancy.current()).toBeNull()
      expect((req as any)._tenantId).toBe('org-42')
      const wrappers = (req as any)._contextWrappers as Array<(next: () => Promise<Response>) => Promise<Response>>
      expect(Array.isArray(wrappers)).toBe(true)
      expect(wrappers.length).toBeGreaterThan(0)
      let inside: string | number | null = null
      await wrappers[0]!(async () => {
        inside = Tenancy.current()
        return new Response('ok')
      })
      expect(inside).toBe('org-42')
      expect(Tenancy.current()).toBeNull()

      const missingReq = makeEnhancedRequest('https://example.com/items', {
        headers: { host: 'example.com' },
      })
      ;(missingReq as any)._middlewareParams = { tenant: 'required' }
      await expect(ResolveTenantMiddleware.handle(missingReq)).rejects.toMatchObject({ status: 400 })
    })
  })

  // -------------------------------------------------------------------------
  // 6. Newsletter Webhook & Form Wizard Draft Save/Resume
  // -------------------------------------------------------------------------
  describe('NewsletterWebhookAction & Form Wizard draft save/resume', () => {
    it('routes POST /api/newsletter/webhooks/{provider} and ingests provider payloads', async () => {
      const emailRoutes = readFileSync(join(REPO_ROOT, 'storage/framework/defaults/routes/email.ts'), 'utf8')
      expect(emailRoutes).toContain("route.post('/api/newsletter/webhooks/{provider}', 'Actions/Newsletter/NewsletterWebhookAction')")

      const unsupportedRes = await NewsletterWebhookAction.handle({
        params: { provider: 'unknown' },
        body: {},
      } as any)
      expect(unsupportedRes.status).toBe(400)

      const prevSecret = process.env.NEWSLETTER_WEBHOOK_SECRET
      process.env.NEWSLETTER_WEBHOOK_SECRET = 'top-secret'
      try {
        const unauthRes = await NewsletterWebhookAction.handle({
          params: { provider: 'sendgrid' },
          headers: new Headers({ 'x-newsletter-webhook-secret': 'wrong' }),
          body: [],
        } as any)
        expect(unauthRes.status).toBe(401)
      }
      finally {
        if (prevSecret === undefined) delete process.env.NEWSLETTER_WEBHOOK_SECRET
        else process.env.NEWSLETTER_WEBHOOK_SECRET = prevSecret
      }

      const failClosedRes = await NewsletterWebhookAction.handle({
        params: { provider: 'sendgrid' },
        headers: new Headers(),
        body: [{ event: 'bounce', email: 'bounced@example.test' }],
      } as any)
      expect(failClosedRes.status).toBe(401)

      const ingestSpy = spyOn(newsletterModule, 'ingestNewsletterWebhook').mockResolvedValue({
        provider: 'sendgrid',
        processed: 1,
        bounces: 1,
        complaints: 0,
        unsubscribes: 0,
        events: [],
      })
      process.env.NEWSLETTER_WEBHOOK_SECRET = 'top-secret'
      try {
        const okRes = await NewsletterWebhookAction.handle({
          params: { provider: 'sendgrid' },
          headers: new Headers({ 'x-newsletter-webhook-secret': 'top-secret' }),
          body: [{ event: 'bounce', email: 'bounced@example.test' }],
        } as any)
        expect(okRes.status).toBe(200)
        expect(ingestSpy).toHaveBeenCalledWith('sendgrid', [{ event: 'bounce', email: 'bounced@example.test' }])
        expect(await okRes.json()).toMatchObject({ ok: true, provider: 'sendgrid', bounces: 1 })
      }
      finally {
        ingestSpy.mockRestore()
        if (prevSecret === undefined) delete process.env.NEWSLETTER_WEBHOOK_SECRET
        else process.env.NEWSLETTER_WEBHOOK_SECRET = prevSecret
      }
    })

    it('saves, validates, updates, and resumes multi-step form drafts via default routes/actions', async () => {
      const formRoutes = readFileSync(join(REPO_ROOT, 'storage/framework/defaults/routes/forms.ts'), 'utf8')
      expect(formRoutes).toContain("route.post('/api/forms/{uuid}/drafts', 'Actions/Forms/FormDraftSaveAction')")
      expect(formRoutes).toContain("route.get('/api/forms/{uuid}/drafts/{token}', 'Actions/Forms/FormDraftResumeAction')")
      expect(formRoutes).toContain("route.post('/api/forms/{uuid}/drafts/resume', 'Actions/Forms/FormDraftResumeAction')")

      const sampleForm: formsModule.FormDefinition = {
        id: 1,
        uuid: 'form-wizard-123',
        slug: 'onboarding',
        name: 'Onboarding Wizard',
        status: 'active',
        fields: [
          { name: 'email', label: 'Email', type: 'email', required: true },
          { name: 'company', label: 'Company', type: 'text', required: false },
        ],
        steps: [
          { id: 'step-1', title: 'Account', fields: ['email'] },
          { id: 'step-2', title: 'Company', fields: ['company'] },
        ],
        settings: {},
      }

      const prevSecret = process.env.APP_KEY
      process.env.APP_KEY = 'test-form-signing-secret-round4-32bytes!'
      const loadFormSpy = spyOn(formsModule, 'loadFormByUuid').mockResolvedValue(sampleForm)

      try {
        const invalidRes = await FormDraftSaveAction.handle({
          params: { uuid: sampleForm.uuid },
          headers: new Headers(),
          body: { stepIndex: 0, values: { email: 'not-an-email' }, validateStep: true },
        } as any)
        expect(invalidRes.status).toBe(422)

        const saveRes = await FormDraftSaveAction.handle({
          params: { uuid: sampleForm.uuid },
          headers: new Headers(),
          body: { stepIndex: 0, values: { email: 'founder@example.test' }, validateStep: true },
        } as any)
        expect(saveRes.status).toBe(201)
        const saved = await saveRes.json() as { draft_id: string, token: string, step_index: number, expires_at: number }
        expect(saved.draft_id).toBeTruthy()
        expect(saved.token.startsWith('fdr.')).toBe(true)

        const updateRes = await FormDraftSaveAction.handle({
          params: { uuid: sampleForm.uuid },
          headers: new Headers(),
          body: { token: saved.token, stepIndex: 1, values: { company: 'Acme Co' } },
        } as any)
        expect(updateRes.status).toBe(201)
        const updated = await updateRes.json() as { draft_id: string, token: string, step_index: number }
        expect(updated.draft_id).toBe(saved.draft_id)

        const resumeRes = await FormDraftResumeAction.handle({
          params: { uuid: sampleForm.uuid, token: updated.token },
          headers: new Headers(),
        } as any)
        expect(resumeRes.status).toBe(200)
        const resumed = await resumeRes.json() as { draft_id: string, step_index: number, values: Record<string, unknown> }
        expect(resumed).toMatchObject({
          draft_id: saved.draft_id,
          step_index: 1,
          values: { email: 'founder@example.test', company: 'Acme Co' },
        })

        const badRes = await FormDraftResumeAction.handle({
          params: { uuid: sampleForm.uuid, token: `${updated.token}tampered` },
          headers: new Headers(),
        } as any)
        expect(badRes.status).toBe(400)
      }
      finally {
        loadFormSpy.mockRestore()
        if (prevSecret === undefined) delete process.env.APP_KEY
        else process.env.APP_KEY = prevSecret
      }
    })
  })

  // -------------------------------------------------------------------------
  // 7. Default SQL Migrations Validity
  // -------------------------------------------------------------------------
  describe('Default SQL migrations', () => {
    it('executes every default migration cleanly on SQLite and creates all expected tables and columns', () => {
      const migrationsDir = join(REPO_ROOT, 'storage/framework/defaults/database/migrations')
      expect(existsSync(migrationsDir)).toBe(true)

      const files = readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort()
      expect(files).toEqual([
        '0000000201-create-remember_tokens-table.sql',
        '0000000202-create-workflow_executions-table.sql',
        '0000000203-create-workflow_steps-table.sql',
        '0000000204-create-outbox_messages-table.sql',
        '0000000205-create-inventory_holds-table.sql',
        '0000000206-create-refunds-table.sql',
        '0000000207-create-auth_impersonations-table.sql',
        '0000000208-add-scope_key-to-user_roles-table.sql',
      ])

      const sqlite = new Database(':memory:')
      const baseUserRolesSql = readFileSync(join(REPO_ROOT, 'database/migrations/0000000103-create-user_roles-table.sql'), 'utf8')
      sqlite.exec(baseUserRolesSql)

      for (const file of files) {
        const sql = readFileSync(join(migrationsDir, file), 'utf8')
        expect(() => sqlite.exec(sql), `Migration ${file}`).not.toThrow()
      }

      const tables = (sqlite.query(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>)
        .map(row => row.name)

      for (const expectedTable of [
        'remember_tokens',
        'workflow_executions',
        'workflow_steps',
        'outbox_messages',
        'inventory_holds',
        'refunds',
        'auth_impersonations',
        'auth_privileged_audits',
        'user_roles',
      ]) {
        expect(tables).toContain(expectedTable)
      }

      const userRolesCols = (sqlite.query('PRAGMA table_info(user_roles)').all() as Array<{ name: string }>)
        .map(col => col.name)
      expect(userRolesCols).toContain('scope_key')

      const rememberCols = (sqlite.query('PRAGMA table_info(remember_tokens)').all() as Array<{ name: string }>)
        .map(col => col.name)
      expect(rememberCols).toEqual(['selector', 'user_id', 'validator_hash', 'expires_at', 'created_at', 'last_used_at'])

      expect(() => sqlite.run(
        `INSERT INTO outbox_messages (id, topic, payload, status, attempts, max_attempts, available_at, created_at)
         VALUES ('msg-1', 'test.topic', '{}', 'pending', 0, 5, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )).not.toThrow()

      sqlite.close()
    })
  })
})
