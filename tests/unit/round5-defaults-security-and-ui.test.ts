import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { createHmac, createSign, generateKeyPairSync } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dashboardSource } from './dashboard-source'
import { join, resolve } from 'node:path'
import { Rbac, setRbacStore } from '@stacksjs/auth/rbac'
import * as commerceModule from '@stacksjs/commerce'
import * as formsModule from '@stacksjs/forms'
import * as newsletterModule from '@stacksjs/newsletter'
import * as queueModule from '@stacksjs/queue'
import { signWebhook } from '@stacksjs/security'

const REPO_ROOT = resolve(import.meta.dir, '../..')

function readRepoFile(relPath: string): string {
  return dashboardSource(join(REPO_ROOT, relPath), 'utf8')
}

function makeMockRequest(options: {
  url?: string
  method?: string
  headers?: Record<string, string>
  params?: Record<string, string>
  query?: Record<string, unknown>
  body?: unknown
  user?: Record<string, unknown> | null
} = {}): any {
  const url = options.url ?? 'https://app.example.com/api/test'
  const method = options.method ?? 'GET'
  const headers = new Headers(options.headers ?? {})
  const params = options.params ?? {}
  const query = options.query ?? {}

  const req: any = new Request(url, {
    method,
    headers,
    ...(options.body !== undefined && method !== 'GET' && method !== 'HEAD'
      ? { body: typeof options.body === 'string' ? options.body : JSON.stringify(options.body) }
      : {}),
  })
  req.params = params
  req.getParam = (key: string) => params[key]
  req.getParamAsInt = (key: string) => Number.parseInt(params[key] ?? '', 10)
  req.get = (key: string) => {
    if (key in query) return query[key]
    if (options.body && typeof options.body === 'object' && key in (options.body as Record<string, unknown>))
      return (options.body as Record<string, unknown>)[key]

    return new URL(url).searchParams.get(key) ?? undefined
  }
  req.all = () => ({ ...(typeof options.body === 'object' && options.body ? options.body : {}), ...query })
  req.only = (keys: string[]) => {
    const all = req.all() as Record<string, unknown>
    const out: Record<string, unknown> = {}

    for (const k of keys) {
      if (k in all) out[k] = all[k]
    }

    return out
  }
  req.user = async () => options.user ?? null
  req.header = (name: string) => headers.get(name)
  return req
}

describe('Round 5+6 Defaults Security, Actions, Routes, Models, Queue Ops & UI', () => {
  afterEach(() => {
    setRbacStore(null as any)
  })

  // =========================================================================
  // 1. P0 Admin Access Control, Gates & Webhook Fail-Closed
  // =========================================================================
  describe('Task 1: Admin Access Control, Gates & Webhook Fail-Closed', () => {
    it('hardens defaults/routes/dashboard.ts groups, /payments rate limiting, /api/queries ordering, product-categories CRUD, and Queue Horizon routes', () => {
      const source = readRepoFile('storage/framework/defaults/routes/dashboard.ts')

      // /payments stays user-scoped (defaultRoles: []) and every Stripe route has rateLimit
      expect(source).toContain("guarded('/payments', undefined, { defaultRoles: [] })")
      const paymentsBlock = source.slice(
        source.indexOf("prefix: '/payments'"),
        source.indexOf("prefix: '/queues'"),
      )
      const paymentRoutes = [...paymentsBlock.matchAll(/route\.(?:get|post|put|patch|delete)\([^\n]+/g)]
      expect(paymentRoutes.length).toBeGreaterThanOrEqual(20)
      for (const m of paymentRoutes)
        expect(m[0]).toContain('.rateLimit(')

      // /api/queries: static /timeline and /frequent are registered BEFORE /{id}
      const queriesBlock = source.slice(
        source.indexOf("prefix: '/api/queries'"),
        source.indexOf("prefix: '/api/monitoring'"),
      )
      const timelineIdx = queriesBlock.indexOf("route.get('/timeline'")
      const frequentIdx = queriesBlock.indexOf("route.get('/frequent'")
      const paramIdx = queriesBlock.indexOf("route.get('/{id}'")
      expect(timelineIdx).toBeGreaterThan(-1)
      expect(frequentIdx).toBeGreaterThan(-1)
      expect(paramIdx).toBeGreaterThan(timelineIdx)
      expect(paramIdx).toBeGreaterThan(frequentIdx)

      // Missing GET/PATCH/DELETE /product-categories/{id} routes are mounted
      expect(source).toContain("route.get('/product-categories/{id}', 'Actions/Commerce/Product/ProductCategoryShowAction')")
      expect(source).toContain("route.patch('/product-categories/{id}', 'Actions/Commerce/Product/ProductCategoryUpdateAction')")
      expect(source).toContain("route.delete('/product-categories/{id}', 'Actions/Commerce/Product/ProductCategoryDestroyAction')")

      // Queue Horizon HTTP ops mounted under /queue
      for (const routeDecl of [
        "route.get('/metrics', 'Actions/Dashboard/Queue/QueueMetricsAction')",
        "route.post('/pause', 'Actions/Dashboard/Queue/QueuePauseAction')",
        "route.post('/resume', 'Actions/Dashboard/Queue/QueueResumeAction')",
        "route.delete('/failed/{id}', 'Actions/Dashboard/Queue/QueueForgetFailedAction')",
        "route.delete('/failed', 'Actions/Dashboard/Queue/QueueFlushFailedAction')",
        "route.get('/dlq', 'Actions/Dashboard/Queue/QueueDlqIndexAction')",
        "route.post('/dlq/{id}/retry', 'Actions/Dashboard/Queue/QueueDlqRetryAction')",
        "route.delete('/dlq', 'Actions/Dashboard/Queue/QueueDlqPurgeAction')",
        "route.post('/quarantine', 'Actions/Dashboard/Queue/QueueQuarantineAction')",
        "route.delete('/quarantine/{jobName}', 'Actions/Dashboard/Queue/QueueQuarantineAction')",
        "route.get('/batches', 'Actions/Dashboard/Queue/BatchIndexAction')",
        "route.get('/batches/{id}', 'Actions/Dashboard/Queue/BatchShowAction')",
        "route.post('/batches/{id}/cancel', 'Actions/Dashboard/Queue/BatchCancelAction')",
      ]) {
        expect(source).toContain(routeDecl)
      }
    })

    it('enforces requireDashboardAdmin defense-in-depth on high-privilege deployment, settings, and log actions', async () => {
      const prevUrl = process.env.APP_URL
      const prevEnv = process.env.APP_ENV
      process.env.APP_URL = 'https://prod.example.com'
      process.env.APP_ENV = 'production'

      try {
        const actions = [
          (await import('../../storage/framework/defaults/app/Actions/Dashboard/Deployments/PreviewDeployment')).default,
          (await import('../../storage/framework/defaults/app/Actions/Dashboard/Deployments/GetDeployScript')).default,
          (await import('../../storage/framework/defaults/app/Actions/Dashboard/Deployments/GetDeploymentLiveTerminalOutput')).default,
          (await import('../../storage/framework/defaults/app/Actions/Dashboard/Settings/MailSettingsGetAction')).default,
          (await import('../../storage/framework/defaults/app/Actions/Dashboard/Infrastructure/LogIndexAction')).default,
          (await import('../../storage/framework/defaults/app/Actions/Logs/LogIndexOrmAction')).default,
        ]

        for (const action of actions) {
          const res = await action.handle(makeMockRequest({ user: null }))
          expect(res instanceof Response).toBe(true)
          expect((res as Response).status).toBe(401)
        }
      }
      finally {
        if (prevUrl === undefined) delete process.env.APP_URL
        else process.env.APP_URL = prevUrl
        if (prevEnv === undefined) delete process.env.APP_ENV
        else process.env.APP_ENV = prevEnv
      }
    })

    it('removes the @stacksjs.com email backdoor from Gates.ts and checks RBAC admin roles', async () => {
      const gatesSource = readRepoFile('storage/framework/defaults/app/Gates.ts')
      expect(gatesSource).not.toContain('@stacksjs.com')
      expect(gatesSource).toContain("from '@stacksjs/auth/rbac'")

      const userRolesMap = new Map<number, Array<{ id: number, name: string, guard_name: string }>>([
        [1, [{ id: 1, name: 'admin', guard_name: 'web' }]],
        [2, [{ id: 2, name: 'member', guard_name: 'web' }]],
      ])

      setRbacStore({
        getUserRoles: async (userId: number) => userRolesMap.get(userId) ?? [],
        getUserDirectPermissions: async () => [],
        getRolePermissions: async () => [],
      } as any)
      Rbac.flushCache()

      const gatesDef = (await import('../../storage/framework/defaults/app/Gates')).default
      const spoofedEmailUser = { id: 2, email: 'attacker@stacksjs.com' }
      const realAdminUser = { id: 1, email: 'ops@customer.test' }

      expect(await gatesDef.gates['access-admin'](spoofedEmailUser)).toBe(false)
      expect(await gatesDef.gates['manage-quarantine'](spoofedEmailUser)).toBe(false)
      expect(await gatesDef.gates['edit-settings'](spoofedEmailUser)).toBe(false)

      expect(await gatesDef.gates['access-admin'](realAdminUser)).toBe(true)
      expect(await gatesDef.gates['manage-quarantine'](realAdminUser)).toBe(true)
      expect(await gatesDef.gates['edit-settings'](realAdminUser)).toBe(true)
      expect(await gatesDef.gates['access-admin'](null)).toBe(false)
    })

    it('fails closed on NewsletterWebhookAction when secrets are unset and verifies provider-native signatures + rate limit', async () => {
      const emailRoutes = readRepoFile('storage/framework/defaults/routes/email.ts')
      expect(emailRoutes).toMatch(/route\.post\('\/api\/newsletter\/webhooks\/\{provider\}'[\s\S]*?\.rateLimit\(/)

      const NewsletterWebhookAction = (await import('../../storage/framework/defaults/app/Actions/Newsletter/NewsletterWebhookAction')).default

      const savedEnv = {
        NEWSLETTER_WEBHOOK_SECRET: process.env.NEWSLETTER_WEBHOOK_SECRET,
        MAILGUN_WEBHOOK_SIGNING_KEY: process.env.MAILGUN_WEBHOOK_SIGNING_KEY,
        SENDGRID_WEBHOOK_PUBLIC_KEY: process.env.SENDGRID_WEBHOOK_PUBLIC_KEY,
        SES_SNS_TOPIC_ARN: process.env.SES_SNS_TOPIC_ARN,
      }
      delete process.env.NEWSLETTER_WEBHOOK_SECRET
      delete process.env.MAILGUN_WEBHOOK_SIGNING_KEY
      delete process.env.SENDGRID_WEBHOOK_PUBLIC_KEY
      delete process.env.SES_SNS_TOPIC_ARN

      const ingestSpy = spyOn(newsletterModule, 'ingestNewsletterWebhook').mockResolvedValue({
        provider: 'mailgun',
        processed: 1,
        bounces: 1,
        complaints: 0,
        unsubscribes: 0,
        events: [],
      })

      try {
        // 1. Fail closed with 401 missing-config when unconfigured
        const missingRes = await NewsletterWebhookAction.handle(makeMockRequest({
          method: 'POST',
          params: { provider: 'sendgrid' },
          body: [{ event: 'bounce', email: 'a@example.test' }],
        }))
        expect(missingRes.status).toBe(401)
        expect(await missingRes.json()).toMatchObject({ ok: false, reason: 'missing-config' })
        expect(ingestSpy).not.toHaveBeenCalled()

        // 2. Mailgun native HMAC signature verification
        process.env.MAILGUN_WEBHOOK_SIGNING_KEY = 'mg-signing-key-test'
        const ts = String(Math.floor(Date.now() / 1000))
        const token = 'abc123token'
        const validSig = createHmac('sha256', 'mg-signing-key-test').update(`${ts}${token}`).digest('hex')

        const badMgRes = await NewsletterWebhookAction.handle(makeMockRequest({
          method: 'POST',
          params: { provider: 'mailgun' },
          body: { signature: { timestamp: ts, token, signature: '0'.repeat(64) }, 'event-data': { event: 'failed' } },
        }))
        expect(badMgRes.status).toBe(401)

        const goodMgRes = await NewsletterWebhookAction.handle(makeMockRequest({
          method: 'POST',
          params: { provider: 'mailgun' },
          body: { signature: { timestamp: ts, token, signature: validSig }, 'event-data': { event: 'failed' } },
        }))
        expect(goodMgRes.status).toBe(200)
        expect(ingestSpy).toHaveBeenCalledTimes(1)

        // 3. SendGrid native ECDSA signature verification
        const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
        process.env.SENDGRID_WEBHOOK_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' }).toString()
        const rawBody = JSON.stringify([{ event: 'bounce', email: 'sg@example.test' }])
        const sgTs = String(Math.floor(Date.now() / 1000))
        const signer = createSign('SHA256')
        signer.update(`${sgTs}${rawBody}`, 'utf8')
        const sgSig = signer.sign(privateKey).toString('base64')

        const goodSgRes = await NewsletterWebhookAction.handle(makeMockRequest({
          method: 'POST',
          params: { provider: 'sendgrid' },
          headers: {
            'x-twilio-email-event-webhook-signature': sgSig,
            'x-twilio-email-event-webhook-timestamp': sgTs,
          },
          body: rawBody,
        }))
        expect(goodSgRes.status).toBe(200)
      }
      finally {
        ingestSpy.mockRestore()

        for (const [key, val] of Object.entries(savedEnv)) {
          if (val === undefined) delete process.env[key]
          else process.env[key] = val
        }
      }
    })
  })

  // =========================================================================
  // 2. Middleware Fixes
  // =========================================================================
  describe('Task 2: Middleware Fixes', () => {
    it('deduplicates replayed webhook deliveries across requests in VerifyWebhook middleware', async () => {
      const { default: VerifyWebhook, resetVerifyWebhookCache } = await import('../../storage/framework/defaults/app/Middleware/VerifyWebhook')
      resetVerifyWebhookCache()

      const prevSecret = process.env.STRIPE_WEBHOOK_SECRET
      process.env.STRIPE_WEBHOOK_SECRET = 'whsec_round5_test_secret'

      try {
        const body = JSON.stringify({ id: 'evt_replay_123', type: 'charge.succeeded' })
        const { header: sig } = signWebhook('whsec_round5_test_secret', body)

        const makeReq = () => {
          const r: any = new Request('https://app.example.com/webhooks/stripe', {
            method: 'POST',
            headers: { 'stripe-signature': sig, 'content-type': 'application/json' },
            body,
          })
          r._middlewareParams = { webhook: 'stripe' }
          return r
        }

        // First delivery passes cleanly
        await expect(VerifyWebhook.handle(makeReq())).resolves.toBeUndefined()

        // Second delivery with identical event id is caught as duplicate
        let caught: unknown

        try {
          await VerifyWebhook.handle(makeReq())
        }
        catch (err) {
          caught = err
        }

        expect(caught instanceof Response).toBe(true)
        expect((caught as Response).status).toBe(200)
        expect(await (caught as Response).json()).toMatchObject({ duplicate: true })
      }
      finally {
        resetVerifyWebhookCache()
        if (prevSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET
        else process.env.STRIPE_WEBHOOK_SECRET = prevSecret
      }
    })

    it('isolates IdempotencyKey responses per principal and strips Set-Cookie on replay', async () => {
      const { createIdempotencyMiddleware, MemoryIdempotencyStore } = await import('../../storage/framework/defaults/app/Middleware/IdempotencyKey')
      const store = new MemoryIdempotencyStore()
      const mw = createIdempotencyMiddleware({ store })

      let calls = 0
      const handler = async (req: Request) => {
        calls++
        const cookie = req.headers.get('cookie') ?? 'none'
        return new Response(JSON.stringify({ calls, cookie }), {
          status: 201,
          headers: {
            'content-type': 'application/json',
            'set-cookie': `session=secret_${calls}; HttpOnly`,
          },
        })
      }

      const reqA1 = new Request('https://app.example.com/api/orders', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'shared-key-1', cookie: 'sid=userA' },
        body: JSON.stringify({ item: 1 }),
      })
      const reqB1 = new Request('https://app.example.com/api/orders', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'shared-key-1', cookie: 'sid=userB' },
        body: JSON.stringify({ item: 1 }),
      })
      const reqA2 = new Request('https://app.example.com/api/orders', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'shared-key-1', cookie: 'sid=userA' },
        body: JSON.stringify({ item: 1 }),
      })

      const resA1 = await mw(reqA1, handler)
      const resB1 = await mw(reqB1, handler)
      const resA2 = await mw(reqA2, handler)

      // Different cookie principals execute independently (no cross-user replay!)
      expect(await resA1.json()).toEqual({ calls: 1, cookie: 'sid=userA' })
      expect(await resB1.json()).toEqual({ calls: 2, cookie: 'sid=userB' })
      expect(calls).toBe(2)

      // Replay for userA returns cached response WITHOUT Set-Cookie header
      expect(resA2.headers.get('Idempotency-Replayed')).toBe('true')
      expect(resA2.headers.get('set-cookie')).toBeNull()
      expect(await resA2.json()).toEqual({ calls: 1, cookie: 'sid=userA' })
    })

    it('reads both convert.empty.strings.to.null and convert.empty.strings middleware params', async () => {
      const ConvertEmptyStrings = (await import('../../storage/framework/defaults/app/Middleware/ConvertEmptyStringsToNull')).default

      const req1: any = {
        _middlewareParams: { 'convert.empty.strings.to.null': 'keepMe' },
        jsonBody: { keepMe: '', clearMe: '' },
      }
      ConvertEmptyStrings.handle(req1)
      expect(req1.jsonBody).toEqual({ keepMe: '', clearMe: null })

      const req2: any = {
        _middlewareParams: { 'convert.empty.strings': 'alsoKeep' },
        jsonBody: { alsoKeep: '', clearMe: '' },
      }
      ConvertEmptyStrings.handle(req2)
      expect(req2.jsonBody).toEqual({ alsoKeep: '', clearMe: null })
    })
  })

  // =========================================================================
  // 3. Mass Assignment, Financial Model Hardening, Draft DoS & Broken Actions
  // =========================================================================
  describe('Task 3: Mass Assignment, Model Hardening, Draft DoS & Broken Actions', () => {
    it('replaces raw request.all() mass assignment with explicit request.only() allowlists across all 28 Commerce Store/Update actions', () => {
      const commerceFiles = [
        'OrderStoreAction.ts', 'OrderUpdateAction.ts',
        'CouponStoreAction.ts', 'CouponUpdateAction.ts',
        'GiftCardStoreAction.ts', 'GiftCardUpdateAction.ts',
        'ReviewStoreAction.ts', 'ReviewUpdateAction.ts',
        'TaxRateStoreAction.ts', 'TaxRateUpdateAction.ts',
        'ReceiptStoreAction.ts', 'ReceiptUpdateAction.ts',
        'PrintDeviceStoreAction.ts', 'PrintDeviceUpdateAction.ts',
        'WaitlistProductStoreAction.ts', 'WaitlistProductUpdateAction.ts',
        'WaitlistRestaurantStoreAction.ts', 'WaitlistRestaurantUpdateAction.ts',
        'Product/ProductStoreAction.ts', 'Product/ProductUpdateAction.ts',
        'Product/ProductCategoryStoreAction.ts', 'Product/ProductCategoryUpdateAction.ts',
        'Product/ProductVariantStoreAction.ts', 'Product/ProductVariantUpdateAction.ts',
        'Product/ProductUnitStoreAction.ts', 'Product/ProductUnitUpdateAction.ts',
        'Product/ManufacturerStoreAction.ts', 'Product/ManufacturerUpdateAction.ts',
      ]

      // What the server works out for itself, so no request names it.
      const serverOwned = ['tracking_token', 'usage_count', 'current_balance', 'is_verified_purchase', 'is_approved']
      // The three places one of them is the action's job. Leaving them out
      // made the dashboard's gift card form drop the balance it was given and
      // its Approve button do nothing (dashboard-commerce-integrity-r2). Each
      // is a dashboard route behind `guard`, never a model's public API, and
      // the balance is checked before it is stored.
      const assignedOnPurpose: Record<string, string[]> = {
        'GiftCardStoreAction.ts': ['current_balance'],
        'GiftCardUpdateAction.ts': ['current_balance'],
        'ReviewUpdateAction.ts': ['is_approved'],
      }

      for (const rel of commerceFiles) {
        const src = readRepoFile(`storage/framework/defaults/app/Actions/Commerce/${rel}`)
        expect(src, `${rel} must not pass request.all() to toSnakeCaseKeys`).not.toContain('toSnakeCaseKeys(request.all())')
        expect(src, `${rel} must use request.only([...])`).toContain('toSnakeCaseKeys(request.only([')

        for (const field of serverOwned) {
          if (assignedOnPurpose[rel]?.includes(field))
            expect(src, `${rel} is where ${field} is set`).toContain(`'${field}'`)
          else
            expect(src, `${rel} must not accept ${field}`).not.toContain(`'${field}'`)
        }
      }

      // A stated balance is a whole number of minor units, never negative and
      // never more than the card was issued for, on a new card and on a
      // partial edit alike.
      for (const rel of ['GiftCardStoreAction.ts', 'GiftCardUpdateAction.ts']) {
        const src = readRepoFile(`storage/framework/defaults/app/Actions/Commerce/${rel}`)
        expect(src).toContain("commerceMinorAmountAliasError(request, ['current_balance', 'currentBalance'], 'Current balance', { min: 0 })")
        expect(src).toContain("errors: { current_balance: ['Current balance cannot exceed initial balance.'] }")
      }

      expect(readRepoFile('storage/framework/defaults/app/Actions/Commerce/GiftCardStoreAction.ts')).toContain('currentBalance > initialBalance')
      expect(readRepoFile('storage/framework/defaults/app/Actions/Commerce/GiftCardUpdateAction.ts')).toContain('mergedCurrent > mergedInitial')

      // And none of the three is reachable without the dashboard's guard.
      const dashboardApiRoutes = readRepoFile('storage/framework/defaults/routes/dashboard-api.ts')
      expect(dashboardApiRoutes).toContain("guard(route.post('/commerce/gift-cards', 'Actions/Commerce/GiftCardStoreAction'))")
      expect(dashboardApiRoutes).toContain("guard(route.patch('/commerce/gift-cards/{id}', 'Actions/Commerce/GiftCardUpdateAction'))")
      expect(dashboardApiRoutes).toContain("guard(route.patch('/commerce/reviews/{id}', 'Actions/Commerce/ReviewUpdateAction'))")
    })

    it('hardens financial model useApi routes to read-only and hides/guards token attributes', async () => {
      const financialModels = [
        (await import('../../storage/framework/defaults/app/Models/commerce/Order')).default,
        (await import('../../storage/framework/defaults/app/Models/commerce/LicenseKey')).default,
        (await import('../../storage/framework/defaults/app/Models/commerce/GiftCard')).default,
        (await import('../../storage/framework/defaults/app/Models/commerce/LoyaltyPoint')).default,
        (await import('../../storage/framework/defaults/app/Models/commerce/Payment')).default,
        (await import('../../storage/framework/defaults/app/Models/commerce/Transaction')).default,
      ]

      for (const model of financialModels) {
        expect(model.traits.useApi.routes, model.name).toEqual(['index', 'show'])
      }

      const Order = (await import('../../storage/framework/defaults/app/Models/commerce/Order')).default
      const FeedbackToken = (await import('../../storage/framework/defaults/app/Models/FeedbackToken')).default
      const MagicLinkToken = (await import('../../storage/framework/defaults/app/Models/MagicLinkToken')).default

      expect((Order.attributes.trackingToken as any).hidden).toBe(true)
      expect((Order.attributes.trackingToken as any).guarded).toBe(true)
      expect((Order.attributes.trackingToken as any).fillable).toBeUndefined()

      expect((FeedbackToken.attributes.token as any).hidden).toBe(true)
      expect((FeedbackToken.attributes.token as any).guarded).toBe(true)
      expect((FeedbackToken.attributes.token as any).fillable).toBeUndefined()

      expect((MagicLinkToken.attributes.token as any).hidden).toBe(true)
      expect((MagicLinkToken.attributes.token as any).guarded).toBe(true)
      expect((MagicLinkToken.attributes.token as any).fillable).toBeUndefined()
    })

    it('clamps FormDraftSaveAction TTL, caps payload at 64 KiB, and bounds in-memory draft store', async () => {
      const { BoundedInMemoryFormDraftStore, resetFormDraftStore } = await import('../../storage/framework/defaults/app/Actions/Forms/draft-store')
      const { default: FormDraftSaveAction, MAX_FORM_DRAFT_TTL_MS } = await import('../../storage/framework/defaults/app/Actions/Forms/FormDraftSaveAction')

      // Bounded store evicts oldest entries at capacity
      const bounded = new BoundedInMemoryFormDraftStore(3)
      const now = Date.now()
      bounded.save({ draftId: 'd1', formUuid: 'f1', stepIndex: 0, values: {}, createdAt: now, updatedAt: now, expiresAt: now + 60_000 })
      bounded.save({ draftId: 'd2', formUuid: 'f1', stepIndex: 0, values: {}, createdAt: now, updatedAt: now, expiresAt: now + 60_000 })
      bounded.save({ draftId: 'd3', formUuid: 'f1', stepIndex: 0, values: {}, createdAt: now, updatedAt: now, expiresAt: now + 60_000 })
      bounded.save({ draftId: 'd4', formUuid: 'f1', stepIndex: 0, values: {}, createdAt: now, updatedAt: now, expiresAt: now + 60_000 })
      expect(bounded.get('d1')).toBeNull()
      expect(bounded.get('d4')).not.toBeNull()
      expect(bounded.size).toBe(3)

      // FormDraftSaveAction rejects >64 KiB payload (413) and clamps TTL to 7 days
      resetFormDraftStore()
      const prevKey = process.env.APP_KEY
      process.env.APP_KEY = 'round5-form-draft-test-secret-32bytes!'
      const loadSpy = spyOn(formsModule, 'loadFormByUuid').mockResolvedValue({
        id: 1,
        uuid: 'draft-test-uuid',
        slug: 'draft-test',
        name: 'Draft Test',
        status: 'active',
        fields: [{ name: 'notes', label: 'Notes', type: 'text', required: false }],
        steps: [],
        settings: {},
      })

      try {
        const oversizedRes = await FormDraftSaveAction.handle(makeMockRequest({
          method: 'POST',
          params: { uuid: 'draft-test-uuid' },
          body: { values: { notes: 'x'.repeat(70_000) } },
        }))
        expect(oversizedRes.status).toBe(413)

        const beforeSave = Date.now()
        const clampedRes = await FormDraftSaveAction.handle(makeMockRequest({
          method: 'POST',
          params: { uuid: 'draft-test-uuid' },
          body: { values: { notes: 'ok' }, ttlMs: 365 * 86_400_000 },
        }))
        expect(clampedRes.status).toBe(201)
        const json = await clampedRes.json() as { expires_at: number }
        expect(json.expires_at).toBeLessThanOrEqual(beforeSave + MAX_FORM_DRAFT_TTL_MS + 5_000)
      }
      finally {
        loadSpy.mockRestore()
        if (prevKey === undefined) delete process.env.APP_KEY
        else process.env.APP_KEY = prevKey
      }
    })

    it('awaits tax.fetchAll() in TaxRateIndexAction and asks for one page of at most 100 rows', async () => {
      const TaxRateIndexAction = (await import('../../storage/framework/defaults/app/Actions/Commerce/TaxRateIndexAction')).default
      const rows = Array.from({ length: 150 }, (_, i) => ({ id: i + 1, name: `Tax ${i + 1}` }))
      const fetchSpy = spyOn(commerceModule.tax, 'fetchAll')
        .mockImplementation(async (limit = rows.length, offset = 0) => rows.slice(offset, offset + limit) as any)

      try {
        const defaultRes = await TaxRateIndexAction.handle(makeMockRequest())
        const defaultJson = await defaultRes.json() as unknown[]
        expect(defaultJson.length).toBe(100)

        const pageRes = await TaxRateIndexAction.handle(makeMockRequest({ query: { page: '2', perPage: '250' } }))
        const pageJson = await pageRes.json() as Array<{ id: number }>
        expect(pageJson.length).toBe(50)
        expect(pageJson[0]?.id).toBe(101)
      }
      finally {
        fetchSpy.mockRestore()
      }
    })

    it('fixes QueryController request handling, SubmitReviewAction ownership, batched storefront lookups, and SQL avg deployment time', () => {
      const qcSource = readRepoFile('storage/framework/defaults/app/Controllers/QueryController.ts')
      expect(qcSource).toContain('getParamAsInt')
      expect(qcSource).toContain('MAX_PER_PAGE = 100')

      const reviewSource = readRepoFile('storage/framework/defaults/app/Actions/Storefront/SubmitReviewAction.ts')
      expect(reviewSource).toContain('keysMatch')
      expect(reviewSource).toContain('tracking_token')
      expect(reviewSource).toContain('request.user')

      const placeOrderSource = readRepoFile('storage/framework/defaults/app/Actions/Storefront/PlaceOrderAction.ts')
      expect(placeOrderSource).toContain(".where('slug', 'in', uniqueSkus)")

      const discountSource = readRepoFile('storage/framework/defaults/app/Actions/Storefront/ApplyDiscountCodeAction.ts')
      expect(discountSource).toContain(".where('slug', 'in', uniqueSkus)")

      const avgDeploySource = readRepoFile('storage/framework/defaults/app/Actions/Dashboard/Deployments/GetAverageDeploymentTime.ts')
      expect(avgDeploySource).toContain("db.fn.avg('duration')")
      expect(avgDeploySource).not.toContain('Deployment.all()')
    })
  })

  // =========================================================================
  // 4. Queue Horizon Dashboard HTTP Operations
  // =========================================================================
  describe('Task 4: Queue Horizon Dashboard HTTP Operations', () => {
    it('enforces admin gate outside local dev and invokes @stacksjs/queue primitives cleanly', async () => {
      const prevUrl = process.env.APP_URL
      const prevEnv = process.env.APP_ENV
      process.env.APP_URL = 'https://prod.example.com'
      process.env.APP_ENV = 'production'

      const QueuePauseAction = (await import('../../storage/framework/defaults/app/Actions/Dashboard/Queue/QueuePauseAction')).default
      const QueueResumeAction = (await import('../../storage/framework/defaults/app/Actions/Dashboard/Queue/QueueResumeAction')).default
      const QueueForgetFailedAction = (await import('../../storage/framework/defaults/app/Actions/Dashboard/Queue/QueueForgetFailedAction')).default
      const QueueFlushFailedAction = (await import('../../storage/framework/defaults/app/Actions/Dashboard/Queue/QueueFlushFailedAction')).default
      const QueueDlqIndexAction = (await import('../../storage/framework/defaults/app/Actions/Dashboard/Queue/QueueDlqIndexAction')).default
      const QueueDlqRetryAction = (await import('../../storage/framework/defaults/app/Actions/Dashboard/Queue/QueueDlqRetryAction')).default
      const QueueDlqPurgeAction = (await import('../../storage/framework/defaults/app/Actions/Dashboard/Queue/QueueDlqPurgeAction')).default
      const QueueQuarantineAction = (await import('../../storage/framework/defaults/app/Actions/Dashboard/Queue/QueueQuarantineAction')).default
      const BatchIndexAction = (await import('../../storage/framework/defaults/app/Actions/Dashboard/Queue/BatchIndexAction')).default
      const BatchShowAction = (await import('../../storage/framework/defaults/app/Actions/Dashboard/Queue/BatchShowAction')).default
      const BatchCancelAction = (await import('../../storage/framework/defaults/app/Actions/Dashboard/Queue/BatchCancelAction')).default
      const QueueMetricsAction = (await import('../../storage/framework/defaults/app/Actions/Dashboard/Queue/QueueMetricsAction')).default

      try {
        // Unauthenticated requests refused in deployed environment
        for (const action of [
          QueuePauseAction,
          QueueResumeAction,
          QueueForgetFailedAction,
          QueueFlushFailedAction,
          QueueDlqIndexAction,
          QueueDlqRetryAction,
          QueueDlqPurgeAction,
          QueueQuarantineAction,
          BatchIndexAction,
          BatchShowAction,
          BatchCancelAction,
          QueueMetricsAction,
        ]) {
          const denied = await action.handle(makeMockRequest({ user: null }))
          expect((denied as Response).status).toBe(401)
        }

        // Now authorize as admin via RBAC store and verify behavioral wiring
        setRbacStore({
          getUserRoles: async (id: number) => id === 99 ? [{ id: 1, name: 'admin', guard_name: 'web' }] : [],
          getUserDirectPermissions: async () => [],
          getRolePermissions: async () => [],
        } as any)

        Rbac.flushCache()
        const adminUser = { id: 99, email: 'admin@example.com' }

        const pauseSpy = spyOn(queueModule, 'pauseQueue').mockResolvedValue(undefined)
        const resumeSpy = spyOn(queueModule, 'resumeQueue').mockResolvedValue(undefined)
        const forgetSpy = spyOn(queueModule, 'forgetFailedJob').mockResolvedValue(true)
        const pruneSpy = spyOn(queueModule, 'pruneFailedJobs').mockResolvedValue(4)
        const dlqListSpy = spyOn(queueModule, 'listDeadLetterJobs').mockResolvedValue([])
        const dlqRetrySpy = spyOn(queueModule, 'retryDeadLetterJob').mockResolvedValue(true)
        const dlqPurgeSpy = spyOn(queueModule, 'purgeDeadLetterJobs').mockResolvedValue(2)
        const quarantineSpy = spyOn(queueModule, 'quarantineJob').mockResolvedValue(undefined)
        const unquarantineSpy = spyOn(queueModule, 'unquarantineJob').mockResolvedValue(undefined)
        const listQuarantinedSpy = spyOn(queueModule, 'listQuarantined').mockResolvedValue([])
        const healthSpy = spyOn(queueModule, 'checkQueueHealth').mockResolvedValue({ status: 'healthy', queues: [], workers: [], alerts: [] } as any)
        const circuitSpy = spyOn(queueModule, 'listCircuitState').mockResolvedValue([])

        try {
          const pRes = await QueuePauseAction.handle(makeMockRequest({ method: 'POST', user: adminUser, body: { queue: 'emails', pauseSeconds: 120 } }))
          expect((pRes as Response).status).toBe(200)
          expect(pauseSpy).toHaveBeenCalledWith('emails', 120)

          const rRes = await QueueResumeAction.handle(makeMockRequest({ method: 'POST', user: adminUser, body: { queue: 'emails' } }))
          expect((rRes as Response).status).toBe(200)
          expect(resumeSpy).toHaveBeenCalledWith('emails')

          const fRes = await QueueForgetFailedAction.handle(makeMockRequest({ method: 'DELETE', user: adminUser, params: { id: '42' } }))
          expect((fRes as Response).status).toBe(200)
          expect(forgetSpy).toHaveBeenCalledWith('42')

          const flRes = await QueueFlushFailedAction.handle(makeMockRequest({ method: 'DELETE', user: adminUser }))
          expect((flRes as Response).status).toBe(200)
          expect(await (flRes as Response).json()).toMatchObject({ success: true, deleted: 4 })

          const dlqIdxRes = await QueueDlqIndexAction.handle(makeMockRequest({ method: 'GET', user: adminUser, query: { queue: 'emails', limit: '999' } }))
          expect((dlqIdxRes as Response).status).toBe(200)
          expect(dlqListSpy).toHaveBeenCalledWith({ queue: 'emails', reason: undefined, limit: 100 })

          const dlqRetryRes = await QueueDlqRetryAction.handle(makeMockRequest({ method: 'POST', user: adminUser, params: { id: '7' } }))
          expect((dlqRetryRes as Response).status).toBe(200)
          expect(dlqRetrySpy).toHaveBeenCalledWith(7)

          const dlqPurgeRes = await QueueDlqPurgeAction.handle(makeMockRequest({ method: 'DELETE', user: adminUser, query: { olderThanDays: '7' } }))
          expect((dlqPurgeRes as Response).status).toBe(200)
          expect(dlqPurgeSpy).toHaveBeenCalledWith(7)

          const qPostRes = await QueueQuarantineAction.handle(makeMockRequest({ method: 'POST', user: adminUser, body: { jobName: 'BrokenJob' } }))
          expect((qPostRes as Response).status).toBe(200)
          expect(quarantineSpy).toHaveBeenCalledWith('BrokenJob', undefined)

          const qDelRes = await QueueQuarantineAction.handle(makeMockRequest({ method: 'DELETE', user: adminUser, params: { jobName: 'BrokenJob' } }))
          expect((qDelRes as Response).status).toBe(200)
          expect(unquarantineSpy).toHaveBeenCalledWith('BrokenJob')

          const mRes = await QueueMetricsAction.handle(makeMockRequest({ method: 'GET', user: adminUser }))
          expect((mRes as Response).status).toBe(200)
          expect(await (mRes as Response).json()).toHaveProperty('health.status', 'healthy')
        }
        finally {
          pauseSpy.mockRestore()
          resumeSpy.mockRestore()
          forgetSpy.mockRestore()
          pruneSpy.mockRestore()
          dlqListSpy.mockRestore()
          dlqRetrySpy.mockRestore()
          dlqPurgeSpy.mockRestore()
          quarantineSpy.mockRestore()
          unquarantineSpy.mockRestore()
          listQuarantinedSpy.mockRestore()
          healthSpy.mockRestore()
          circuitSpy.mockRestore()
        }
      }
      finally {
        if (prevUrl === undefined) delete process.env.APP_URL
        else process.env.APP_URL = prevUrl
        if (prevEnv === undefined) delete process.env.APP_ENV
        else process.env.APP_ENV = prevEnv
      }
    })
  })

  // =========================================================================
  // 5. Frontend STX, Mail Template, A11y, SEO & Cleanup
  // =========================================================================
  describe('Task 5: Frontend STX, Mail Template, A11y, SEO & Cleanup', () => {
    it('ships default order-confirmation.stx without PetStore copy and never re-reads {{ in a product name', async () => {
      const tplPath = join(REPO_ROOT, 'storage/framework/defaults/resources/emails/order-confirmation.stx')
      expect(existsSync(tplPath)).toBe(true)
      const tpl = dashboardSource(tplPath, 'utf8')
      expect(tpl).toContain("props.appName || 'Stacks'")
      expect(tpl).not.toContain('PetStore')

      const mailer = readRepoFile('storage/framework/defaults/app/Mail/OrderConfirmation.ts')
      expect(mailer).toContain("config.app.name || 'Stacks'")
      expect(mailer).not.toContain('PetStore')

      // The mailer hands the template the items themselves, and the template
      // writes each name as text. A name that carries template syntax or
      // markup has to arrive as the customer typed it: not read a second time
      // as an expression, and not as HTML.
      expect(mailer).toContain('items: options.items.map(')
      const { template } = await import('@stacksjs/email')
      const { html } = await template('order-confirmation', {
        variables: {
          orderId: 7,
          orderUrl: 'https://shop.example.com/orders/7',
          customerName: 'Ada',
          appName: 'Corner Shop',
          items: [{ name: 'Mug {{ appName }} {!! orderUrl !!} <b>bold</b>', qty: 1, lineTotalLabel: '$1.00' }],
          subtotalLabel: '$1.00',
          shippingLabel: '$0.00',
          totalLabel: '$1.00',
        },
        inline: false,
      })
      const row = html.slice(html.indexOf('Mug '), html.indexOf('&times; 1'))
      expect(row.length).toBeGreaterThan(0)
      expect(row).not.toContain('Corner Shop')
      expect(row).not.toContain('https://shop.example.com/orders/7')
      expect(row).not.toContain('{{')
      expect(row).not.toContain('{!!')
      expect(row).toContain('&lt;b&gt;bold&lt;/b&gt;')
    }, 60_000)

    it('fixes CookieConsent, TwoFactorLogin, QuarantineDashboard, uploads CSRF, embed sandbox, form block, Register, and ForumReplyForm', () => {
      const twoFa = readRepoFile('storage/framework/defaults/resources/components/Dashboard/Auth/TwoFactorLogin.stx')
      expect(twoFa).toContain('trimmed.length >= 6 && trimmed.length <= 64')
      expect(twoFa).toContain('ssrAuth.twoFactor.subtitle')
      expect(readRepoFile('storage/framework/defaults/functions/auth-i18n.ts')).toContain('recovery code')

      const quarantine = readRepoFile('storage/framework/defaults/resources/components/Dashboard/Security/QuarantineDashboard.stx')
      expect(quarantine).toContain('dashboardApi')
      expect(quarantine).not.toContain('await fetch(')

      const uploads = readRepoFile('storage/framework/defaults/functions/uploads.ts')
      expect(uploads).toContain('withCsrfHeader')

      const embed = readRepoFile('storage/framework/defaults/resources/views/cms/blocks/embed.stx')
      expect(embed).toContain('sandbox="allow-scripts allow-presentation"')
      expect(embed).not.toContain('allow-same-origin')

      const formBlock = readRepoFile('storage/framework/defaults/resources/views/cms/blocks/form.stx')
      expect(formBlock).toContain('encodeURIComponent(uuid)')
      expect(formBlock).toContain('loadError')
      expect(formBlock).toContain(':for="fieldInputId(field.name)"')
      expect(formBlock).toContain('role="alert"')
      expect(formBlock).toContain(':aria-invalid=')

      const register = readRepoFile('storage/framework/defaults/resources/components/Dashboard/Auth/Register.stx')
      expect(register).toContain('role="alert"')
      expect(register).toContain('autocomplete="name"')
      expect(register).toContain('autocomplete="email"')
      expect(register).toContain('autocomplete="new-password"')
      expect(register).toContain('privacyUrl() || termsUrl()')

      const registerDash = readRepoFile('storage/framework/defaults/resources/components/Dashboard/Auth/RegisterDashboard.stx')
      expect(registerDash).toContain('if (isLoading()) return')
      expect(registerDash).toContain('reload: true')

      const forum = readRepoFile('storage/framework/defaults/resources/components/Forum/ForumReplyForm.stx')
      expect(forum).toContain('@submit.prevent="handleSubmit"')
      expect(forum).toContain('@click="applyFormat(')
      expect(forum).toContain('aria-label="Bold"')
      expect(forum).toContain('charCount()')
    })

    it('removes vanilla DOM JS & unsafe raw HTML across STX components and main.ts', () => {
      const toggleDark = readRepoFile('storage/framework/defaults/resources/components/Buttons/ToggleDark.stx')
      expect(toggleDark).not.toContain('document.')
      expect(toggleDark).toContain('useDark()')
      expect(toggleDark).toContain('@click="toggleDark"')

      const cartDrawer = readRepoFile('storage/framework/defaults/resources/components/Storefront/CartDrawer.stx')
      expect(cartDrawer).not.toContain('document.')
      expect(cartDrawer).not.toContain('window')
      expect(cartDrawer).not.toContain('Your bowl')
      expect(cartDrawer).not.toContain('Pick a treat')

      const gallery = readRepoFile('storage/framework/defaults/resources/components/Storefront/ProductGallery.stx')
      expect(gallery).not.toContain('document.')
      expect(gallery).not.toContain('window')
      expect(gallery).toContain('@click="selectThumb(')

      const navBar = readRepoFile('storage/framework/defaults/resources/components/NativeNavBar.stx')
      expect(navBar).not.toContain('window.location')
      expect(navBar).toContain('useRoute()')

      const layout = readRepoFile('storage/framework/defaults/resources/layouts/storefront.stx')
      expect(layout).not.toContain('(window as Window')
      expect(layout).toContain('<link rel="canonical"')
      expect(layout).toContain('property="og:title"')
      expect(layout).toContain('name="twitter:card"')

      const teamMember = readRepoFile('storage/framework/defaults/resources/components/Docs/TeamMember.stx')
      expect(teamMember).not.toContain('{!! data.description !!}')
      expect(teamMember).toContain('{{ data.description }}')
      expect(teamMember).toContain('href="/{{ func }}" target="_blank" rel="noopener noreferrer"')

      const taskbar = readRepoFile('resources/components/Taskbar.stx')
      expect(taskbar).not.toContain('onclick=')
      expect(taskbar).not.toContain('window.open(')
      expect(taskbar).toContain('rel="noopener noreferrer"')
      expect(taskbar).toContain('@click=')

      const mainTs = readRepoFile('storage/framework/defaults/resources/assets/scripts/main.ts')
      expect(mainTs).not.toContain('taskBtn.innerHTML =')
      expect(mainTs).not.toContain('contentEl.innerHTML =')
      expect(mainTs).not.toContain('taskbarContextMenu.innerHTML =')
      expect(mainTs).not.toMatch(/window\.open\([^)]*'_blank'\)/)
    })

    it('fixes storefront & dashboard accessibility, SEO, and removes leaked PetStore copy', () => {
      const contact = readRepoFile('storage/framework/defaults/resources/views/checkout/contact.stx')
      expect(contact).toContain('for="checkout-email"')
      expect(contact).toContain('id="checkout-email"')

      const shipping = readRepoFile('storage/framework/defaults/resources/views/checkout/shipping.stx')
      expect(shipping).toContain('for="shipping-name"')
      expect(shipping).toContain('id="shipping-zip"')
      expect(shipping).not.toContain('bowl')

      const payment = readRepoFile('storage/framework/defaults/resources/views/checkout/payment.stx')
      expect(payment).toContain('for="checkout-card-number"')
      expect(payment).toContain('id="checkout-card-cvc"')

      const cart = readRepoFile('storage/framework/defaults/resources/views/cart.stx')
      expect(cart).not.toContain('Your bowl')
      expect(cart).not.toContain('Pick a treat')
      expect(cart).toContain("aria-describedby=\"{{ codeError ? 'discount-code-error' : '' }}\"")

      const footer = readRepoFile('storage/framework/defaults/resources/components/Storefront/Footer.stx')
      expect(footer).not.toContain('real animals')
      expect(footer).not.toContain('All treats')

      const header = readRepoFile('storage/framework/defaults/resources/components/Storefront/Header.stx')
      expect(header).toContain('aria-label="Toggle navigation menu"')
      expect(header).toContain('id="storefront-mobile-nav"')

      const summary = readRepoFile('storage/framework/defaults/resources/components/Storefront/OrderSummary.stx')
      const dlMatch = summary.match(/<dl[\s\S]*?<\/dl>/)
      expect(dlMatch).not.toBeNull()
      expect(dlMatch![0]).not.toContain('freeShippingNote')
      expect(dlMatch![0]).not.toContain('<p ')

      const steps = readRepoFile('storage/framework/defaults/resources/components/Storefront/CheckoutSteps.stx')
      expect(steps).toContain("aria-current=\"{{ i === currentIndex ? 'step' : 'false' }}\"")

      const subscribe = readRepoFile('storage/framework/defaults/resources/components/Marketing/SubscribeForm.stx')
      expect(subscribe).toContain("useId('subscribe-email')")
      expect(subscribe).not.toContain('id="subscribe-email"')

      const input = readRepoFile('storage/framework/defaults/resources/components/Dashboard/UI/Input.stx')
      expect(input).toContain(':aria-describedby="describedBy()"')
      expect(input).toContain('role="alert"')

      const modal = readRepoFile('storage/framework/defaults/resources/components/Dashboard/UI/Modal.stx')
      expect(modal).toContain('tabindex="-1"')

      const drawer = readRepoFile('storage/framework/defaults/resources/components/Dashboard/UI/Drawer.stx')
      expect(drawer).toContain('tabindex="-1"')

      const homeView = readRepoFile('storage/framework/defaults/resources/views/index.stx')
      expect(homeView).not.toContain('<main')

      const cmsPage = readRepoFile('storage/framework/defaults/resources/views/cms/page.stx')
      expect(cmsPage).toContain('<link rel="canonical"')
      expect(cmsPage).toContain('property="og:title"')
      expect(cmsPage).toContain('name="twitter:card"')
    })
  })
})
