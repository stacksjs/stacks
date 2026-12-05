import type { FormDefinition, FormFieldDefinition } from '../src/types'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const DB_PATH = join(tmpdir(), `stacks-forms-sec-conc-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'testing'

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
const {
  deliverFormWebhook,
  InMemoryFormDraftStore,
  resumeFormDraft,
  saveFormDraft,
  signFormRenderTimestamp,
  submitForm,
  validateSubmission,
  verifyFormRenderTimestamp,
  verifyTurnstileToken,
} = await import('../src/index')

const TEST_SECRET = 'forms-security-round7-secret-32b!'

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
    uuid: 'form-uuid-alpha',
    siteId: 1,
    name: 'Security Form',
    handle: 'security-form',
    status: 'active',
    settings: {},
    fields: [
      makeField({ name: 'email', type: 'email', label: 'Email', required: true, position: 1 }),
      makeField({ name: 'sig', type: 'signature', label: 'Signature', required: false, position: 2 }),
    ],
    ...overrides,
  }
}

describe('forms security: webhook SSRF guard, retry/backoff clamp & header hardening', () => {
  const submitRes = {
    ok: true as const,
    submissionId: 1,
    submissionUuid: 'sub-1',
    status: 'complete' as const,
    amountCents: null,
    confirmation: null,
    redirect: null,
  }
  const submission = { email: 'user@example.com', name: 'Ada', values: { email: 'user@example.com' } }

  test('blocks private, loopback, link-local metadata, and internal webhook URLs (SSRF)', async () => {
    const blockedUrls = [
      'http://127.0.0.1:8080/hook',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/internal',
      'http://192.168.1.5/admin',
      'http://[::1]:3000/hook',
      'http://localhost/hook',
      'https://db.internal/hook',
      'https://user:pass@hooks.example.com/hook',
    ]

    for (const url of blockedUrls) {
      let called = false
      const res = await deliverFormWebhook(
        makeForm({ settings: { webhookUrl: url } }),
        submitRes,
        submission,
        {
          fetch: (async () => {
            called = true
            return new Response('ok', { status: 200 })
          }) as unknown as typeof fetch,
        },
      )
      expect(res.ok).toBe(false)
      expect(res.attempts).toBe(0)
      expect(called).toBe(false)
    }
  })

  test('clamps maxRetries <= 5, protects X-Stacks-* / Content-Type headers, blocks Host override, and sets redirect=error & timeout', async () => {
    let attempts = 0
    let lastInit: RequestInit | undefined
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      attempts++
      lastInit = init
      return new Response('server error', { status: 503 })
    }) as typeof fetch

    const form = makeForm({
      settings: {
        webhookUrl: 'https://hooks.example.com/receive',
        webhookSecret: TEST_SECRET,
        webhook: {
          url: 'https://hooks.example.com/receive',
          headers: {
            'Host': 'evil.internal',
            'host': 'evil-lower.internal',
            'Content-Type': 'text/plain',
            'X-Stacks-Event': 'spoofed.event',
            'x-stacks-signature': 't=0,v1=forged',
            'X-Custom-Tenant': 'acme',
          },
        },
      },
    })

    const res = await deliverFormWebhook(form, submitRes, submission, {
      retries: 99,
      retryDelayMs: 0,
      fetch: fakeFetch,
    })

    // Clamped to 5 retries => 6 total attempts max
    expect(res.ok).toBe(false)
    expect(attempts).toBe(6)
    expect(lastInit?.redirect).toBe('error')
    expect(lastInit?.signal).toBeInstanceOf(AbortSignal)

    const headers = lastInit?.headers as Record<string, string>
    expect(headers.Host).toBeUndefined()
    expect(headers.host).toBeUndefined()
    expect(headers['Content-Type']).toBe('application/json')
    expect(headers['X-Stacks-Event']).toBe('form.submission.created')
    expect(headers['X-Stacks-Form-Uuid']).toBe('form-uuid-alpha')
    expect(headers['X-Stacks-Signature']).not.toBe('t=0,v1=forged')
    expect(headers['X-Custom-Tenant']).toBe('acme')
  })
})

describe('forms security: stored XSS prevention in signature fields', () => {
  const form = makeForm()

  test('rejects svg+xml data URLs, HTML tags (< / >), and vbscript:/javascript: schemes while accepting PNG/JPEG/WebP & plain names', () => {
    // Reject SVG data URL (can contain embedded <script> / onload)
    expect(validateSubmission(form, {
      email: 'ada@example.com',
      sig: 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+',
    }).ok).toBe(false)

    // Reject HTML/script tags and vbscript: in text signatures
    expect(validateSubmission(form, { email: 'ada@example.com', sig: '<script>alert(1)</script>' }).ok).toBe(false)
    expect(validateSubmission(form, { email: 'ada@example.com', sig: '<img src=x onerror=alert(1)>' }).ok).toBe(false)
    expect(validateSubmission(form, { email: 'ada@example.com', sig: 'Ada > Bob' }).ok).toBe(false)
    expect(validateSubmission(form, { email: 'ada@example.com', sig: 'vbscript:msgbox(1)' }).ok).toBe(false)
    expect(validateSubmission(form, { email: 'ada@example.com', sig: '  VbScRiPt:foo' }).ok).toBe(false)

    // Accept PNG, JPEG, WebP base64 and plain typed signatures
    expect(validateSubmission(form, { email: 'ada@example.com', sig: 'data:image/png;base64,AAAA' }).ok).toBe(true)
    expect(validateSubmission(form, { email: 'ada@example.com', sig: 'data:image/jpeg;base64,AAAA' }).ok).toBe(true)
    expect(validateSubmission(form, { email: 'ada@example.com', sig: 'data:image/webp;base64,AAAA' }).ok).toBe(true)
    expect(validateSubmission(form, { email: 'ada@example.com', sig: 'Ada Lovelace' }).ok).toBe(true)
  })
})

describe('forms security: form-bound render timestamps, Turnstile timeout, draft IDOR & bounded store, transactional submissions', () => {
  test('signFormRenderTimestamp binds to formUuid and blocks cross-form replay; verifyTurnstileToken sets AbortSignal.timeout', async () => {
    const t0 = 1_700_000_000_000
    const boundToken = signFormRenderTimestamp(t0, TEST_SECRET, { formUuid: 'form-A' })

    expect(verifyFormRenderTimestamp(boundToken, { secret: TEST_SECRET, formUuid: 'form-A', nowMs: t0 + 5000 })).toEqual({
      ok: true,
      renderedAtMs: t0,
      elapsedMs: 5000,
      formUuid: 'form-A',
    })
    // Replaying form-A's render token on form-B is rejected
    expect(verifyFormRenderTimestamp(boundToken, { secret: TEST_SECRET, formUuid: 'form-B', nowMs: t0 + 5000 })).toEqual({
      ok: false,
      reason: 'form_mismatch',
    })

    // Unbound token rejected when formUuid verification is required
    const unboundToken = signFormRenderTimestamp(t0, TEST_SECRET)
    expect(verifyFormRenderTimestamp(unboundToken, { secret: TEST_SECRET, formUuid: 'form-A', nowMs: t0 + 5000 })).toEqual({
      ok: false,
      reason: 'form_mismatch',
    })

    // Turnstile fetch includes AbortSignal timeout and redirect: 'error'
    let capturedInit: RequestInit | undefined
    await verifyTurnstileToken('tok', {
      secret: 'sec',
      fetch: (async (_u: string | URL | Request, init?: RequestInit) => {
        capturedInit = init
        return new Response(JSON.stringify({ success: true }), { status: 200 })
      }) as typeof fetch,
    })
    expect(capturedInit?.signal).toBeInstanceOf(AbortSignal)
    expect(capturedInit?.redirect).toBe('error')
  })

  test('saveFormDraft prevents IDOR draft hijacking and InMemoryFormDraftStore enforces maxEntries cap', async () => {
    const store = new InMemoryFormDraftStore({ maxEntries: 3 })
    const t0 = 1_700_000_000_000

    const d1 = await saveFormDraft(store, { formUuid: 'f1', stepIndex: 0, values: { secret: 'victim' }, ttlMs: 10_000, nowMs: t0 }, TEST_SECRET)

    // Updating without resumeToken or with mismatched draftId/forged token is rejected
    await expect(saveFormDraft(store, { draftId: d1.draftId, formUuid: 'f1', stepIndex: 1, values: { secret: 'pwned' }, nowMs: t0 + 100 }, TEST_SECRET)).rejects.toThrow()
    await expect(saveFormDraft(store, { draftId: d1.draftId, resumeToken: `${d1.token}bad`, formUuid: 'f1', stepIndex: 1, values: {}, nowMs: t0 + 100 }, TEST_SECRET)).rejects.toThrow()

    // Victim's draft remains untouched
    const intact = await resumeFormDraft(store, d1.token, { formUuid: 'f1', secret: TEST_SECRET, nowMs: t0 + 200 })
    expect(intact.ok && intact.draft.values.secret).toBe('victim')

    // Bounded store evicts oldest entries beyond maxEntries = 3
    await saveFormDraft(store, { formUuid: 'f1', stepIndex: 0, values: { n: 2 }, ttlMs: 10_000, nowMs: t0 + 1 }, TEST_SECRET)
    await saveFormDraft(store, { formUuid: 'f1', stepIndex: 0, values: { n: 3 }, ttlMs: 10_000, nowMs: t0 + 2 }, TEST_SECRET)
    await saveFormDraft(store, { formUuid: 'f1', stepIndex: 0, values: { n: 4 }, ttlMs: 10_000, nowMs: t0 + 3 }, TEST_SECRET)
    expect(store.size).toBe(3)
    expect(store.get(d1.draftId, t0 + 4)).toBeNull()
  })

  test('concurrent submitForm calls enforce maxSubmissions and preventDuplicateEmail atomically in a transaction', async () => {
    const cappedForm = makeForm({
      id: 99,
      settings: { maxSubmissions: 1, preventDuplicateEmail: true },
    })

    const results = await Promise.all([
      submitForm(cappedForm, { email: 'race@example.com' }),
      submitForm(cappedForm, { email: 'race@example.com' }),
      submitForm(cappedForm, { email: 'other@example.com' }),
    ])

    const successes = results.filter(r => r.ok)
    const conflicts = results.filter(r => !r.ok && r.status === 409)
    expect(successes).toHaveLength(1)
    expect(conflicts).toHaveLength(2)
  })
})
