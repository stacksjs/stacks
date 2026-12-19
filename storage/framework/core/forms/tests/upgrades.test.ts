import type { FormDefinition, FormFieldDefinition } from '../src/types'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const DB_PATH = join(tmpdir(), `stacks-forms-upgrades-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'testing'

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
const {
  activeFormSteps,
  createFormDraftToken,
  createTurnstileVerifier,
  deliverFormWebhook,
  dispatchSubmissionNotifications,
  exportSubmissionsCsvStream,
  fetchSubmissions,
  InMemoryFormDraftStore,
  publicDefinition,
  resumeFormDraft,
  saveFormDraft,
  signFormRenderTimestamp,
  signWebhookPayload,
  submitForm,
  validateFormStep,
  validateSubmission,
  verifyFormDraftToken,
  verifyFormRenderTimestamp,
  verifyTurnstileToken,
  verifyWebhookSignature,
} = await import('../src/index')

const TEST_SECRET = 'forms-test-hmac-secret-32-bytes-minimum!'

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
    CREATE TABLE IF NOT EXISTS forms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid VARCHAR(255) UNIQUE,
      site_id INTEGER,
      name VARCHAR(255) NOT NULL,
      handle VARCHAR(64) NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'draft',
      settings TEXT,
      created_at TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()

  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS form_fields (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      form_id INTEGER NOT NULL,
      name VARCHAR(64) NOT NULL,
      label VARCHAR(255) NOT NULL,
      type VARCHAR(32) NOT NULL,
      required BOOLEAN DEFAULT 0,
      position INTEGER DEFAULT 0,
      width VARCHAR(8) DEFAULT 'full',
      options TEXT,
      conditions TEXT,
      created_at TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()

  await db.unsafe(`
    CREATE TABLE IF NOT EXISTS form_submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid VARCHAR(255) UNIQUE,
      form_id INTEGER NOT NULL,
      site_id INTEGER,
      data TEXT NOT NULL,
      email VARCHAR(255),
      name VARCHAR(255),
      status VARCHAR(32) NOT NULL DEFAULT 'complete',
      amount_cents INTEGER,
      payment_intent_id VARCHAR(255),
      ip VARCHAR(64),
      submitted_at TIMESTAMP,
      created_at TIMESTAMP,
      updated_at TIMESTAMP
    )
  `).execute()
})

beforeEach(async () => {
  await forceConfig()
  await db.unsafe('DELETE FROM form_submissions').execute()
  await db.unsafe('DELETE FROM form_fields').execute()
  await db.unsafe('DELETE FROM forms').execute()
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

function makeField(overrides: Partial<FormFieldDefinition> & { name: string, type: FormFieldDefinition['type'] }): FormFieldDefinition {
  return {
    label: overrides.name,
    required: false,
    position: 0,
    width: 'full',
    options: {},
    conditions: null,
    ...overrides,
  }
}

function makeForm(overrides: Partial<FormDefinition> = {}): FormDefinition {
  return {
    id: 1,
    uuid: '11111111-2222-3333-4444-555555555555',
    siteId: 1,
    name: 'Admissions',
    handle: 'admissions',
    status: 'active',
    settings: {},
    fields: [
      makeField({ name: 'full_name', type: 'text', label: 'Full Name', required: true, position: 1 }),
      makeField({ name: 'email', type: 'email', label: 'Email', required: true, position: 2 }),
    ],
    ...overrides,
  }
}

describe('signed render timestamps & CAPTCHA verification', () => {
  test('signFormRenderTimestamp and verifyFormRenderTimestamp validate elapsed time, expiry, and tampering', () => {
    const renderedAt = 1_700_000_000_000
    const token = signFormRenderTimestamp(renderedAt, TEST_SECRET)

    const valid = verifyFormRenderTimestamp(token, { secret: TEST_SECRET, nowMs: renderedAt + 5000, minElapsedMs: 3000 })
    expect(valid).toEqual({ ok: true, renderedAtMs: renderedAt, elapsedMs: 5000 })

    const tooFast = verifyFormRenderTimestamp(token, { secret: TEST_SECRET, nowMs: renderedAt + 1000, minElapsedMs: 3000 })
    expect(tooFast.ok).toBe(false)
    if (!tooFast.ok) expect(tooFast.reason).toBe('too_fast')

    const expired = verifyFormRenderTimestamp(token, { secret: TEST_SECRET, nowMs: renderedAt + 100_000, maxAgeMs: 60_000 })
    expect(expired.ok).toBe(false)
    if (!expired.ok) expect(expired.reason).toBe('expired')

    const future = verifyFormRenderTimestamp(token, { secret: TEST_SECRET, nowMs: renderedAt - 500 })
    expect(future.ok).toBe(false)
    if (!future.ok) expect(future.reason).toBe('future')

    const tampered = `${token.slice(0, -2)}xx`
    expect(verifyFormRenderTimestamp(tampered, { secret: TEST_SECRET, nowMs: renderedAt + 5000 })).toEqual({ ok: false, reason: 'invalid' })
    expect(verifyFormRenderTimestamp(token, { secret: 'wrong-secret', nowMs: renderedAt + 5000 })).toEqual({ ok: false, reason: 'invalid' })
  })

  test('verifyTurnstileToken posts form-urlencoded payload and maps response fields', async () => {
    const calls: Array<{ url: string, init?: RequestInit }> = []
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      return new Response(JSON.stringify({
        success: true,
        challenge_ts: '2026-05-01T12:00:00Z',
        hostname: 'example.com',
        action: 'contact',
      }), { status: 200 })
    }) as typeof fetch

    const ok = await verifyTurnstileToken('tok_123', {
      secret: 'turnstile-secret',
      remoteIp: '203.0.113.5',
      fetch: fakeFetch,
    })
    expect(ok).toEqual({
      ok: true,
      challengeTs: '2026-05-01T12:00:00Z',
      hostname: 'example.com',
      action: 'contact',
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toContain('challenges.cloudflare.com/turnstile')
    expect(String(calls[0]!.init?.body)).toContain('secret=turnstile-secret')
    expect(String(calls[0]!.init?.body)).toContain('response=tok_123')
    expect(String(calls[0]!.init?.body)).toContain('remoteip=203.0.113.5')

    expect(await verifyTurnstileToken('', { secret: 's', fetch: fakeFetch })).toEqual({
      ok: false,
      errorCodes: ['missing-input-response'],
    })

    const failingVerifier = createTurnstileVerifier('s', {
      fetch: (async () => new Response(JSON.stringify({ 'success': false, 'error-codes': ['invalid-input-response'] }), { status: 200 })) as typeof fetch,
    })
    expect(await failingVerifier.verify('bad-token')).toEqual({
      ok: false,
      errorCodes: ['invalid-input-response'],
    })
  })

  test('submitForm wires names, requireFields, renderToken, and captchaVerifier', async () => {
    const form = makeForm()

    // link_in_name verdict wired into submitForm
    const linkSpam = await submitForm(form, {
      full_name: 'Visit https://spam.example/win',
      email: 'victim@example.com',
    })
    expect(linkSpam.ok).toBe(false)
    if (!linkSpam.ok && linkSpam.status === 422) {
      expect(linkSpam.errors.full_name).toContain('Links')
    }
    expect(await fetchSubmissions(form.id)).toHaveLength(0)

    // requireFields verdict wired into submitForm
    const missing = await submitForm(form, {
      full_name: 'Ada Lovelace',
      email: 'ada@example.com',
    }, {
      spamPolicy: { requireFields: true },
    })
    expect(missing.ok).toBe(false)
    if (!missing.ok && missing.status === 422) {
      expect(missing.errors._form).toContain('Missing required')
    }

    // Signed renderToken satisfies requireFields & rejects too_fast or tampered tokens
    const now = new Date('2026-06-01T12:00:10Z')
    const fastToken = signFormRenderTimestamp(now.getTime() - 1000, TEST_SECRET, { formUuid: form.uuid })
    const fastRes = await submitForm(form, {
      full_name: 'Ada Lovelace',
      email: 'ada@example.com',
    }, {
      honeypot: '',
      renderToken: fastToken,
      renderTokenSecret: TEST_SECRET,
      spamPolicy: { requireFields: true, minSubmitSeconds: 3 },
      now,
    })
    expect(fastRes.ok).toBe(false)
    if (!fastRes.ok) expect(fastRes.status).toBe(429)

    const goodToken = signFormRenderTimestamp(now.getTime() - 10_000, TEST_SECRET, { formUuid: form.uuid })

    // Failing CAPTCHA verifier rejects before write
    const badCaptcha = await submitForm(form, {
      full_name: 'Ada Lovelace',
      email: 'ada@example.com',
    }, {
      honeypot: '',
      renderToken: goodToken,
      renderTokenSecret: TEST_SECRET,
      spamPolicy: { requireFields: true },
      captchaToken: 'invalid',
      captchaVerifier: { verify: async () => ({ ok: false, errorCodes: ['invalid-input-response'] }) },
      now,
    })
    expect(badCaptcha.ok).toBe(false)
    if (!badCaptcha.ok && badCaptcha.status === 422)
      expect(badCaptcha.errors._captcha).toContain('CAPTCHA')

    // Passing renderToken + requireFields + CAPTCHA succeeds and persists
    const okRes = await submitForm(form, {
      full_name: 'Ada Lovelace',
      email: 'ada@example.com',
    }, {
      honeypot: '',
      renderToken: goodToken,
      renderTokenSecret: TEST_SECRET,
      spamPolicy: { requireFields: true },
      captchaToken: 'valid-token',
      captchaVerifier: { verify: async tok => ({ ok: tok === 'valid-token' }) },
      now,
    })
    expect(okRes.ok).toBe(true)
    expect(await fetchSubmissions(form.id)).toHaveLength(1)
  })
})

describe('expanded field types validation', () => {
  const richForm = makeForm({
    fields: [
      makeField({ name: 'age', type: 'number', label: 'Age', required: true, options: { min: 18, max: 120 }, position: 1 }),
      makeField({ name: 'website', type: 'url', label: 'Website', required: true, position: 2 }),
      makeField({ name: 'preferred_time', type: 'time', label: 'Time', required: true, position: 3 }),
      makeField({
        name: 'interests',
        type: 'multiselect',
        label: 'Interests',
        required: true,
        options: {
          min: 1,
          max: 2,
          choices: [
            { label: 'Music', value: 'music' },
            { label: 'Sports', value: 'sports' },
            { label: 'Art', value: 'art' },
          ],
        },
        position: 4,
      }),
      makeField({ name: 'satisfaction', type: 'rating', label: 'Rating', required: true, options: { min: 1, max: 5 }, position: 5 }),
      makeField({ name: 'campaign_ref', type: 'hidden', label: 'Ref', options: { max: 50 }, position: 6 }),
      makeField({ name: 'consent_sig', type: 'signature', label: 'Signature', required: true, position: 7 }),
    ],
  })

  test('accepts and coerces valid values for all new field types', () => {
    const res = validateSubmission(richForm, {
      age: '29',
      website: 'https://stacksjs.com/docs',
      preferred_time: '14:30:00',
      interests: ['music', 'art'],
      satisfaction: '5',
      campaign_ref: 'spring-2026',
      consent_sig: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.values.age).toBe(29)
      expect(res.values.website).toBe('https://stacksjs.com/docs')
      expect(res.values.preferred_time).toBe('14:30:00')
      expect(res.values.interests).toEqual(['music', 'art'])
      expect(res.values.satisfaction).toBe(5)
      expect(res.values.campaign_ref).toBe('spring-2026')
    }
  })

  test('rejects invalid values across all new field types', () => {
    const res = validateSubmission(richForm, {
      age: 12,
      website: 'javascript:alert(1)',
      preferred_time: '25:99',
      interests: ['music', 'sports', 'art'],
      satisfaction: 6,
      campaign_ref: 'x'.repeat(80),
      consent_sig: 'data:text/html;base64,PHNjcmlwdD4=',
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(Object.keys(res.errors).sort()).toEqual([
        'age',
        'campaign_ref',
        'consent_sig',
        'interests',
        'preferred_time',
        'satisfaction',
        'website',
      ])
    }

    // Empty array on required multiselect fails required check
    const emptyMulti = validateSubmission(richForm, {
      age: 25,
      website: 'https://example.com',
      preferred_time: '09:15',
      interests: [],
      satisfaction: 4,
      consent_sig: 'Ada Lovelace',
    })
    expect(emptyMulti.ok).toBe(false)
    if (!emptyMulti.ok)
      expect(emptyMulti.errors.interests).toContain('required')
  })
})

describe('submission controls (opensAt, closesAt, maxSubmissions, preventDuplicateEmail)', () => {
  test('enforces opensAt and closesAt windows', async () => {
    const form = makeForm({
      settings: {
        opensAt: '2026-06-10T00:00:00Z',
        closesAt: '2026-06-20T00:00:00Z',
      },
    })

    const before = await submitForm(form, { full_name: 'Ada', email: 'ada@example.com' }, { now: new Date('2026-06-09T23:59:59Z') })
    expect(before.ok).toBe(false)
    if (!before.ok && 'message' in before) {
      expect(before.status).toBe(409)
      expect(before.message).toContain('not open')
    }

    const after = await submitForm(form, { full_name: 'Ada', email: 'ada@example.com' }, { now: new Date('2026-06-20T00:00:01Z') })
    expect(after.ok).toBe(false)
    if (!after.ok && 'message' in after) {
      expect(after.status).toBe(409)
      expect(after.message).toContain('no longer accepting')
    }

    const during = await submitForm(form, { full_name: 'Ada', email: 'ada@example.com' }, { now: new Date('2026-06-15T12:00:00Z') })
    expect(during.ok).toBe(true)
  })

  test('enforces maxSubmissions and preventDuplicateEmail', async () => {
    const form = makeForm({
      settings: {
        maxSubmissions: 2,
        preventDuplicateEmail: true,
      },
    })

    const first = await submitForm(form, { full_name: 'Ada', email: 'Ada@Example.com' })
    expect(first.ok).toBe(true)

    // Duplicate email (case-insensitive) is rejected with 409
    const dup = await submitForm(form, { full_name: 'Ada Again', email: 'ada@example.com' })
    expect(dup.ok).toBe(false)
    if (!dup.ok && 'message' in dup) {
      expect(dup.status).toBe(409)
      expect(dup.message).toContain('already been received')
    }

    const second = await submitForm(form, { full_name: 'Grace', email: 'grace@example.com' })
    expect(second.ok).toBe(true)

    // 3rd submission hits maxSubmissions = 2
    const third = await submitForm(form, { full_name: 'Alan', email: 'alan@example.com' })
    expect(third.ok).toBe(false)
    if (!third.ok && 'message' in third) {
      expect(third.status).toBe(409)
      expect(third.message).toContain('maximum number')
    }
  })
})

describe('multi-step wizards & save/resume drafts', () => {
  const wizardForm = makeForm({
    fields: [
      makeField({ name: 'full_name', type: 'text', label: 'Full Name', required: true, position: 1 }),
      makeField({ name: 'account_type', type: 'select', label: 'Type', required: true, position: 2, options: { choices: [{ label: 'Personal', value: 'personal' }, { label: 'Business', value: 'business' }] } }),
      makeField({ name: 'company_name', type: 'text', label: 'Company', required: true, position: 3 }),
      makeField({ name: 'email', type: 'email', label: 'Email', required: true, position: 4 }),
    ],
    steps: [
      { id: 'basics', title: 'Basics', fields: ['full_name', 'account_type'] },
      {
        id: 'company',
        title: 'Company Details',
        description: 'Only for business accounts',
        fields: ['company_name'],
        condition: { action: 'show', logic: 'all', rules: [{ field: 'account_type', op: 'eq', value: 'business' }] },
      },
      { id: 'contact', title: 'Contact', fields: ['email'] },
    ],
  })

  test('validates step-by-step and skips conditional steps cleanly', () => {
    expect(publicDefinition(wizardForm).steps).toHaveLength(3)

    // Missing required field on step 0 fails
    const badStep0 = validateFormStep(wizardForm, 0, { full_name: 'Ada' })
    expect(badStep0.ok).toBe(false)
    if (!badStep0.ok) expect(badStep0.errors.account_type).toContain('required')

    // Personal account skips step 1 -> nextStepIndex jumps from 0 to 2
    const personalStep0 = validateFormStep(wizardForm, 0, { full_name: 'Ada', account_type: 'personal' })
    expect(personalStep0.ok).toBe(true)
    if (personalStep0.ok) {
      expect(personalStep0.skipped).toBe(false)
      expect(personalStep0.nextStepIndex).toBe(2)
    }

    const skippedStep1 = validateFormStep(wizardForm, 1, { full_name: 'Ada', account_type: 'personal' })
    expect(skippedStep1.ok).toBe(true)
    if (skippedStep1.ok) {
      expect(skippedStep1.skipped).toBe(true)
      expect(skippedStep1.nextStepIndex).toBe(2)
    }

    expect(activeFormSteps(wizardForm, { account_type: 'personal' }).map(s => s.id)).toEqual(['basics', 'contact'])
    expect(activeFormSteps(wizardForm, { account_type: 'business' }).map(s => s.id)).toEqual(['basics', 'company', 'contact'])

    // Business account requires step 1
    const bizStep0 = validateFormStep(wizardForm, 0, { full_name: 'Ada', account_type: 'business' })
    expect(bizStep0.ok && bizStep0.nextStepIndex).toBe(1)

    const bizStep1Fail = validateFormStep(wizardForm, 1, { full_name: 'Ada', account_type: 'business' })
    expect(bizStep1Fail.ok).toBe(false)
    if (!bizStep1Fail.ok) expect(bizStep1Fail.errors.company_name).toContain('required')
  })

  test('signed save-and-resume draft tokens and FormDraftStore lifecycle', async () => {
    const store = new InMemoryFormDraftStore()
    const baseMs = 1_700_000_000_000

    const saved = await saveFormDraft(store, {
      formUuid: wizardForm.uuid,
      stepIndex: 1,
      values: { full_name: 'Ada', account_type: 'business' },
      ttlMs: 60_000,
      nowMs: baseMs,
    }, TEST_SECRET)

    const verified = verifyFormDraftToken(saved.token, { formUuid: wizardForm.uuid, secret: TEST_SECRET, nowMs: baseMs + 1000 })
    expect(verified.ok).toBe(true)
    if (verified.ok) expect(verified.payload.stepIndex).toBe(1)

    // Wrong form UUID rejected
    expect(verifyFormDraftToken(saved.token, { formUuid: 'other-form', secret: TEST_SECRET, nowMs: baseMs + 1000 }))
      .toEqual({ ok: false, reason: 'form_mismatch' })

    // Resume from store
    const resumed = await resumeFormDraft(store, saved.token, { formUuid: wizardForm.uuid, secret: TEST_SECRET, nowMs: baseMs + 1000 })
    expect(resumed.ok).toBe(true)
    if (resumed.ok) {
      expect(resumed.draft.values).toEqual({ full_name: 'Ada', account_type: 'business' })
    }

    // Update existing draft merges values (requires verified resumeToken)
    const updated = await saveFormDraft(store, {
      draftId: saved.draftId,
      resumeToken: saved.token,
      formUuid: wizardForm.uuid,
      stepIndex: 2,
      values: { company_name: 'Analytical Engines Ltd' },
      ttlMs: 60_000,
      nowMs: baseMs + 5000,
    }, TEST_SECRET)
    const resumed2 = await resumeFormDraft(store, updated.token, { secret: TEST_SECRET, nowMs: baseMs + 6000 })
    expect(resumed2.ok).toBe(true)
    if (resumed2.ok) {
      expect(resumed2.draft.stepIndex).toBe(2)
      expect(resumed2.draft.values).toEqual({
        full_name: 'Ada',
        account_type: 'business',
        company_name: 'Analytical Engines Ltd',
      })
    }

    // Expired draft token rejected
    const expiredToken = createFormDraftToken({ formUuid: wizardForm.uuid, ttlMs: 1000, nowMs: baseMs }, TEST_SECRET)
    expect(verifyFormDraftToken(expiredToken, { secret: TEST_SECRET, nowMs: baseMs + 2000 }))
      .toEqual({ ok: false, reason: 'expired' })
  })
})

describe('outbound signed webhooks & streaming CSV export', () => {
  test('signWebhookPayload / verifyWebhookSignature and deliverFormWebhook with retries', async () => {
    const body = JSON.stringify({ hello: 'world' })
    const signed = signWebhookPayload(body, TEST_SECRET, 1_700_000_000)
    expect(verifyWebhookSignature(body, signed.signature, TEST_SECRET, { nowSeconds: 1_700_000_010 })).toBe(true)
    expect(verifyWebhookSignature(body, signed.signature, 'wrong', { nowSeconds: 1_700_000_010 })).toBe(false)
    expect(verifyWebhookSignature(`${body}!`, signed.signature, TEST_SECRET, { nowSeconds: 1_700_000_010 })).toBe(false)
    expect(verifyWebhookSignature(body, signed.signature, TEST_SECRET, { nowSeconds: 1_700_001_000, toleranceSeconds: 300 })).toBe(false)

    // Retry transient 503 then succeed on attempt 2
    let attempts = 0
    let receivedSig = ''
    let receivedBody = ''
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      attempts++
      receivedSig = (init?.headers as Record<string, string>)['X-Stacks-Signature'] ?? ''
      receivedBody = String(init?.body ?? '')
      if (attempts === 1)
        return new Response('unavailable', { status: 503 })
      return new Response('ok', { status: 200 })
    }) as typeof fetch

    const form = makeForm({
      settings: {
        webhookUrl: 'https://hooks.example.com/forms',
        webhookSecret: TEST_SECRET,
      },
    })
    const submitRes = {
      ok: true as const,
      submissionId: 42,
      submissionUuid: 'sub-uuid-42',
      status: 'complete' as const,
      amountCents: null,
      confirmation: 'Thanks!',
      redirect: null,
    }
    const submission = { email: 'ada@example.com', name: 'Ada', values: { full_name: 'Ada', email: 'ada@example.com' } }

    const delivery = await deliverFormWebhook(form, submitRes, submission, {
      retries: 2,
      retryDelayMs: 0,
      fetch: fakeFetch,
    })
    expect(delivery).toEqual({ ok: true, attempts: 2, status: 200 })
    expect(verifyWebhookSignature(receivedBody, receivedSig, TEST_SECRET)).toBe(true)
    expect(JSON.parse(receivedBody).submission.uuid).toBe('sub-uuid-42')

    // 400 is not retried
    let badAttempts = 0
    const badDelivery = await deliverFormWebhook(form, submitRes, submission, {
      retries: 3,
      retryDelayMs: 0,
      fetch: (async () => { badAttempts++; return new Response('bad', { status: 400 }) }) as typeof fetch,
    })
    expect(badDelivery.ok).toBe(false)
    expect(badAttempts).toBe(1)

    // dispatchSubmissionNotifications delivers webhook alongside emails
    let dispatched = false
    await dispatchSubmissionNotifications(form, submitRes, submission, {
      skipEmail: true,
      retryDelayMs: 0,
      fetch: (async () => { dispatched = true; return new Response('ok', { status: 200 }) }) as typeof fetch,
    })
    expect(dispatched).toBe(true)
  })

  test('exportSubmissionsCsvStream streams AsyncIterable rows and neutralizes formula injection', async () => {
    const form = makeForm({
      fields: [
        makeField({ name: 'full_name', type: 'text', label: 'Full Name', position: 1 }),
        makeField({ name: 'notes', type: 'textarea', label: 'Notes', position: 2 }),
        makeField({ name: 'divider', type: 'section_break', label: 'Divider', position: 3 }),
      ],
    })

    async function* generateRows() {
      yield {
        id: 1,
        uuid: 'u-1',
        values: { full_name: '=CMD|"/C calc"!A0', notes: 'hello, "world"' },
        email: '+evil@example.com',
        name: '-attacker',
        status: 'complete',
        amountCents: 2500,
        submittedAt: '2026-06-01 10:00:00',
      }
      yield {
        id: 2,
        uuid: 'u-2',
        values: { full_name: '@SUM(1+1)', notes: '\t=1+1' },
        email: 'safe@example.com',
        name: 'Safe User',
        status: 'complete',
        amountCents: null,
        submittedAt: '2026-06-01 10:05:00',
      }
    }

    const stream = exportSubmissionsCsvStream(generateRows(), { form, includeBom: true })
    expect(stream).toBeInstanceOf(ReadableStream)

    const bytes = new Uint8Array(await new Response(stream).arrayBuffer())
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xEF, 0xBB, 0xBF])

    const csv = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
    expect(csv.startsWith('\uFEFFFull Name,Notes,Email,Name,Status,Amount,Submitted at\n')).toBe(true)
    const lines = csv.slice(1).split('\n')
    expect(lines).toHaveLength(3)
    expect(lines[1]).toContain(`"'=CMD|""/C calc""!A0"`)
    expect(lines[1]).toContain(`"hello, ""world"""`)
    expect(lines[1]).toContain(`'+evil@example.com`)
    expect(lines[1]).toContain(`'-attacker`)
    expect(lines[1]).toContain('25.00')
    expect(lines[2]).toContain(`'@SUM(1+1)`)
    expect(lines[2]).toContain(`'\t=1+1`)
    expect(csv).not.toContain('Divider')
  })
})

test('a discarded hidden name cannot block a valid submission', async () => {
  const form = makeForm({
    fields: [
      makeField({ name: 'kind', type: 'text' }),
      makeField({
        name: 'company_name', type: 'text',
        conditions: { action: 'show', logic: 'all', rules: [{ field: 'kind', op: 'eq', value: 'business' }] },
      }),
    ],
  })
  const company = { company_name: 'www.example.com' }
  expect((await submitForm(form, { ...company, kind: 'personal' })).ok).toBe(true)
  expect((await submitForm(form, { ...company, kind: 'business' })).ok).toBe(false)
  expect((await fetchSubmissions(form.id)).map(row => row.values)).toEqual([{ kind: 'personal' }])
})
