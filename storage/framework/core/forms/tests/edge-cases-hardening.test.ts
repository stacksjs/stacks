import type { FormDefinition, FormFieldDefinition, SubmissionListRow } from '../src/types'
import { describe, expect, test } from 'bun:test'
import { evaluateConditions, visibleFields } from '../src/conditions'
import { deliverFormWebhook, signWebhookPayload, verifyWebhookSignature } from '../src/notifications'
import { checkSubmissionSpam } from '../src/spam'
import { exportSubmissionsCsvStream } from '../src/submissions'
import { checkUpload, extensionOf, isOwnedUploadPath, malwareUploadRefusal, resolveUploadLimits } from '../src/uploads'
import { validateSubmission } from '../src/validate'
import { InMemoryFormDraftStore, resumeFormDraft, saveFormDraft } from '../src/wizard'

const TEST_SECRET = 'forms-hardening-secret-32-bytes!!'

function makeField(overrides: Partial<FormFieldDefinition> & { name: string }): FormFieldDefinition {
  return {
    label: overrides.name,
    type: 'text',
    required: false,
    position: 0,
    width: 'full',
    options: {},
    conditions: null,
    ...overrides,
  }
}

function makeForm(fields: FormFieldDefinition[], overrides: Partial<FormDefinition> = {}): FormDefinition {
  return {
    id: 1,
    uuid: '11111111-2222-3333-4444-555555555555',
    siteId: null,
    name: 'Hardening Form',
    handle: 'hardening',
    status: 'active',
    settings: {},
    fields,
    ...overrides,
  }
}

describe('@stacksjs/forms hardening — conditional logic', () => {
  test('numeric gt/lt reject arrays, objects, booleans, NaN, Infinity, and blank rule values', () => {
    const lt10 = { action: 'show' as const, logic: 'all' as const, rules: [{ field: 'n', op: 'lt' as const, value: 10 }] }
    const gtNeg5 = { action: 'show' as const, logic: 'all' as const, rules: [{ field: 'n', op: 'gt' as const, value: -5 }] }

    for (const badActual of [[], ['5'], {}, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, true, false, '', '   ']) {
      expect(evaluateConditions(lt10, { n: badActual })).toBe(false)
      expect(evaluateConditions(gtNeg5, { n: badActual })).toBe(false)
    }

    // Blank / non-finite rule.value must not coerce to 0
    for (const badRuleVal of ['', '   ', null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(evaluateConditions({
        action: 'show',
        logic: 'all',
        rules: [{ field: 'n', op: 'gt', value: badRuleVal as unknown as number }],
      }, { n: 5 })).toBe(false)
      expect(evaluateConditions({
        action: 'show',
        logic: 'all',
        rules: [{ field: 'n', op: 'lt', value: badRuleVal as unknown as number }],
      }, { n: -5 })).toBe(false)
    }

    expect(evaluateConditions(lt10, { n: ' 9.5 ' })).toBe(true)
    expect(evaluateConditions(gtNeg5, { n: -4.9 })).toBe(true)
  })

  test('handles deep chains (12 levels), diamond DAGs, and 3-node cycles', () => {
    // 12-level chain f11 -> f10 -> ... -> f0 in reverse order
    const chain: FormFieldDefinition[] = []
    for (let i = 11; i >= 0; i--) {
      chain.push(makeField({
        name: `f${i}`,
        position: i,
        conditions: i === 0
          ? null
          : { action: 'show', logic: 'all', rules: [{ field: `f${i - 1}`, op: 'eq', value: 'go' }] },
      }))
    }

    const allGo: Record<string, string> = {}
    for (let i = 0; i < 12; i++) allGo[`f${i}`] = 'go'
    expect(visibleFields(chain, allGo).map(f => f.name)).toHaveLength(12)

    // Breaking link f5 hides f6..f11 even when they have values
    const brokenAt5 = { ...allGo, f5: 'stop' }
    expect(visibleFields(chain, brokenAt5).map(f => f.name)).toEqual(['f0', 'f1', 'f2', 'f3', 'f4', 'f5'])

    // Diamond DAG: D depends on B and C; both B and C depend on A
    const diamond = [
      makeField({
        name: 'd',
        position: 4,
        conditions: {
          action: 'show',
          logic: 'all',
          rules: [
            { field: 'b', op: 'eq', value: '1' },
            { field: 'c', op: 'eq', value: '1' },
          ],
        },
      }),
      makeField({ name: 'b', position: 2, conditions: { action: 'show', logic: 'all', rules: [{ field: 'a', op: 'eq', value: 'on' }] } }),
      makeField({ name: 'c', position: 3, conditions: { action: 'show', logic: 'all', rules: [{ field: 'a', op: 'eq', value: 'on' }] } }),
      makeField({ name: 'a', position: 1 }),
    ]
    expect(visibleFields(diamond, { a: 'on', b: '1', c: '1' }).map(f => f.name)).toEqual(['a', 'b', 'c', 'd'])
    expect(visibleFields(diamond, { a: 'off', b: '1', c: '1' }).map(f => f.name)).toEqual(['a'])

    // 3-node cycle A -> B -> C -> A throws RangeError
    const triCycle = [
      makeField({ name: 'a', conditions: { action: 'show', logic: 'any', rules: [{ field: 'b', op: 'not_empty' }] } }),
      makeField({ name: 'b', conditions: { action: 'show', logic: 'any', rules: [{ field: 'c', op: 'not_empty' }] } }),
      makeField({ name: 'c', conditions: { action: 'show', logic: 'any', rules: [{ field: 'a', op: 'not_empty' }] } }),
    ]
    expect(() => visibleFields(triCycle, { a: '1', b: '1', c: '1' })).toThrow(RangeError)
  })
})

describe('@stacksjs/forms hardening — field validation boundaries', () => {
  test('validates time, url, signature, rating, number, hidden, and multiselect edge cases', () => {
    const form = makeForm([
      makeField({ name: 'time', type: 'time', required: true }),
      makeField({ name: 'site', type: 'url', required: true }),
      makeField({ name: 'sig', type: 'signature', required: true }),
      makeField({ name: 'stars', type: 'rating', required: true, options: { min: 1, max: 5 } }),
      makeField({ name: 'qty', type: 'number', required: true, options: { min: -10, max: 100 } }),
      makeField({ name: 'meta', type: 'hidden', required: true, options: { max: 20 } }),
      makeField({
        name: 'tags',
        type: 'multiselect',
        required: true,
        options: { min: 1, max: 2, choices: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }] },
      }),
    ])

    // Exact valid boundaries
    const valid = validateSubmission(form, {
      time: '23:59:59',
      site: 'https://example.com/path?a=1',
      sig: 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
      stars: 1,
      qty: -10,
      meta: false,
      tags: ['a'],
    })
    expect(valid.ok).toBe(true)

    // Invalid boundary values
    const invalid = validateSubmission(form, {
      time: '24:00:00',
      site: 'file:///etc/passwd',
      sig: 'javascript:alert(1)',
      stars: 2.5,
      qty: Number.POSITIVE_INFINITY,
      meta: { nested: true },
      tags: ['a', 'unknown'],
    })
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) {
      expect(Object.keys(invalid.errors).sort()).toEqual(['meta', 'qty', 'sig', 'site', 'stars', 'tags', 'time'])
    }

    // Leading-whitespace javascript: in signature and data:text/javascript rejected
    const xssForm = makeForm([makeField({ name: 'sig', type: 'signature', required: true })])
    expect(validateSubmission(xssForm, { sig: '  JaVaScRiPt:alert(1)' }).ok).toBe(false)
    expect(validateSubmission(xssForm, { sig: 'data:text/javascript;base64,YWxlcnQoMSk=' }).ok).toBe(false)
  })
})

describe('@stacksjs/forms hardening — honeypot & anti-spam', () => {
  test('catches non-string honeypot values and blocks malformed timing bypass under requireFields', () => {
    for (const botHoneypot of [123, 0, true, ['spam'], { url: 'http://x' }]) {
      expect(checkSubmissionSpam({ honeypot: botHoneypot, renderedAtMs: 5000 })).toBe('honeypot')
    }
    expect(checkSubmissionSpam({ honeypot: false, renderedAtMs: 5000 })).toBeNull()
    expect(checkSubmissionSpam({ honeypot: ['', '  '], renderedAtMs: 5000 })).toBeNull()

    // Under requireFields: true, whitespace / non-numeric / NaN / Infinity timing must fail as missing_fields
    for (const badTiming of ['   ', 'abc', Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, {}, []]) {
      expect(checkSubmissionSpam({ honeypot: '', renderedAtMs: badTiming }, { requireFields: true })).toBe('missing_fields')
    }

    // Negative elapsed time is still caught as too_fast
    expect(checkSubmissionSpam({ honeypot: '', renderedAtMs: -500 }, { requireFields: true })).toBe('too_fast')
  })
})

describe('@stacksjs/forms hardening — CSV export & formula neutralization', () => {
  test('neutralizes formula prefixes, avoids prototype leakage, handles empty & cancelled streams', async () => {
    const fields = [
      makeField({ name: 'a', label: '=HEADER', position: 1 }),
      makeField({ name: 'toString', label: 'ToStringCol', position: 2 }),
      makeField({ name: 'b', label: 'B', position: 3 }),
    ]

    const rows: SubmissionListRow[] = [
      {
        id: 1,
        uuid: 'u1',
        values: { a: '  =HYPERLINK("http://evil")', b: '\r+1+2' },
        email: '@evil.com',
        name: '-name',
        status: 'complete',
        amountCents: 0,
        submittedAt: '2026-06-01',
      },
    ]

    const csv = await new Response(exportSubmissionsCsvStream(rows, { fields })).text()
    const lines = csv.split('\n')
    expect(lines[0]).toBe(`'=HEADER,ToStringCol,B,Email,Name,Status,Amount,Submitted at`)
    // `toString` is NOT an own property on row.values, so it must render empty (not native function source)
    expect(lines[1]).not.toContain('native code')
    expect(lines[1]).toContain(`"'  =HYPERLINK(""http://evil"")",,`)
    expect(lines[1]).toContain(`"'\r+1+2"`)
    expect(lines[1]).toContain(`'@evil.com`)
    expect(lines[1]).toContain(`'-name`)
    expect(lines[1]).toContain(',0.00,')

    // Empty stream with explicit fields emits header only and respects includeMetadataColumns: false
    const emptyCsv = await new Response(
      exportSubmissionsCsvStream([], { fields: [makeField({ name: 'x', label: 'X', position: 1 })], includeMetadataColumns: false }),
    ).text()
    expect(emptyCsv).toBe('X')

    // Stream cancellation calls iterator.return()
    let returned = false
    const asyncIterable: AsyncIterable<SubmissionListRow> = {
      [Symbol.asyncIterator]() {
        let i = 0
        return {
          async next() {
            i++
            return {
              done: false,
              value: { id: i, uuid: `u-${i}`, values: { col: `v${i}` }, email: null, name: null, status: 'complete', amountCents: null, submittedAt: null },
            }
          },
          async return() {
            returned = true
            return { done: true, value: undefined }
          },
        }
      },
    }
    const reader = exportSubmissionsCsvStream(asyncIterable).getReader()
    await reader.read()
    await reader.cancel()
    expect(returned).toBe(true)
  })
})

describe('@stacksjs/forms hardening — uploads, webhooks & draft isolation', () => {
  test('upload path checks reject blank/malformed form.uuid, control bytes, and non-finite limits', () => {
    expect(isOwnedUploadPath({ uuid: '' }, 'forms//evil.pdf')).toBe(false)
    expect(isOwnedUploadPath({ uuid: '../other' }, 'forms/../other/evil.pdf')).toBe(false)
    expect(isOwnedUploadPath({ uuid: 'a/b' }, 'forms/a/b/evil.pdf')).toBe(false)
    expect(isOwnedUploadPath({ uuid: 'ok-uuid' }, 'forms/ok-uuid/file\u0000.pdf')).toBe(false)
    expect(isOwnedUploadPath({ uuid: 'ok-uuid' }, 'forms/ok-uuid/dir/')).toBe(false)

    expect(extensionOf('.hidden')).toBe('')
    expect(extensionOf('dir/sub.dir/file')).toBe('')
    expect(extensionOf('archive.tar.GZ')).toBe('gz')

    const field = makeField({ name: 'doc', type: 'file', options: { maxSizeMb: Number.POSITIVE_INFINITY } })
    expect(resolveUploadLimits(field).maxBytes).toBe(10 * 1024 * 1024)
    expect(checkUpload(field, { name: 'a.pdf', size: Number.NaN })?.status).toBe(422)
    expect(checkUpload(field, { name: 'a.pdf', size: -10 })?.status).toBe(422)

    expect(malwareUploadRefusal({ code: 'MALWARE_DETECTED' }, field)).toEqual({ status: 422, message: 'doc could not be accepted.' })
    expect(malwareUploadRefusal({ code: 'MALWARE_SCAN_FAILED' }, field)).toEqual({ status: 503, message: 'doc could not be checked. Try again shortly.' })
    expect(malwareUploadRefusal(new Error('other'), field)).toBeNull()
  })

  test('webhook signature rejects malformed t/v1 tokens, supports multi-v1 rotation, and rejects non-http URLs', async () => {
    const body = '{"ok":true}'
    const ts = 1_700_000_000
    const signed = signWebhookPayload(body, TEST_SECRET, ts)

    // Multiple v1 signatures (key rotation) — second matches
    const rotatedHeader = `t=${ts},v1=deadbeef,v1=${signed.digest}`
    expect(verifyWebhookSignature(body, rotatedHeader, TEST_SECRET, { nowSeconds: ts + 5 })).toBe(true)

    // Malformed t=ts=extra or v1=digest=extra must be rejected (no silent split truncation)
    expect(verifyWebhookSignature(body, `t=${ts}=999,v1=${signed.digest}`, TEST_SECRET, { nowSeconds: ts + 5 })).toBe(false)
    expect(verifyWebhookSignature(body, `t=${ts},v1=${signed.digest}=extra`, TEST_SECRET, { nowSeconds: ts + 5 })).toBe(false)
    expect(verifyWebhookSignature(body, `t=999999999999999999999999,v1=${signed.digest}`, TEST_SECRET, { nowSeconds: ts, toleranceSeconds: 0 })).toBe(false)

    // deliverFormWebhook rejects non-http(s) protocols without calling fetch
    let called = false
    const form = makeForm([], { settings: { webhookUrl: 'file:///etc/passwd' } })
    const res = await deliverFormWebhook(
      form,
      { ok: true, submissionId: 1, submissionUuid: 's1', status: 'complete', amountCents: null, confirmation: null, redirect: null },
      { email: null, name: null, values: {} },
      { fetch: (async () => { called = true; return new Response('ok') }) as unknown as typeof fetch },
    )
    expect(res.ok).toBe(false)
    expect(res.attempts).toBe(0)
    expect(called).toBe(false)
  })

  test('saveFormDraft refuses cross-form draft hijack and InMemoryFormDraftStore prunes expired entries', async () => {
    const store = new InMemoryFormDraftStore()
    const t0 = 1_700_000_000_000

    const draftA = await saveFormDraft(store, {
      formUuid: 'form-A',
      stepIndex: 1,
      values: { secret_field: 'confidential' },
      ttlMs: 10_000,
      nowMs: t0,
    }, TEST_SECRET)

    // Attempting to update draftA's draftId without a resumeToken must throw (IDOR protection)
    await expect(saveFormDraft(store, {
      draftId: draftA.draftId,
      formUuid: 'form-A',
      stepIndex: 0,
      values: { secret_field: 'overwritten' },
      ttlMs: 10_000,
      nowMs: t0 + 1000,
    }, TEST_SECRET)).rejects.toThrow('resumeToken')

    // Attempting to update draftA's draftId under form-B must throw instead of leaking/overwriting
    await expect(saveFormDraft(store, {
      draftId: draftA.draftId,
      resumeToken: draftA.token,
      formUuid: 'form-B',
      stepIndex: 0,
      values: {},
      ttlMs: 10_000,
      nowMs: t0 + 1000,
    }, TEST_SECRET)).rejects.toThrow('different form')

    // Original draft remains intact for form-A
    const intact = await resumeFormDraft(store, draftA.token, { formUuid: 'form-A', secret: TEST_SECRET, nowMs: t0 + 2000 })
    expect(intact.ok).toBe(true)
    if (intact.ok)
      expect(intact.draft.values).toEqual({ secret_field: 'confidential' })

    expect(store.size).toBe(1)
    expect(store.pruneExpired(t0 + 10_001)).toBe(1)
    expect(store.size).toBe(0)
  })
})
