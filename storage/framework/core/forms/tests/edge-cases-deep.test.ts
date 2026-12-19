import type { FormDefinition, FormFieldDefinition, FormStep } from '../src/types'
import { describe, expect, test } from 'bun:test'
import { evaluateConditions, visibleFields } from '../src/conditions'
import {
  checkSubmissionSpam,
  nameContainsLink,
  signFormRenderTimestamp,
  verifyFormRenderTimestamp,
  verifyTurnstileToken,
} from '../src/spam'
import {
  activeFormSteps,
  createFormDraftToken,
  InMemoryFormDraftStore,
  isStepVisible,
  resolveFormSteps,
  resumeFormDraft,
  saveFormDraft,
  validateFormStep,
  verifyFormDraftToken,
} from '../src/wizard'

const SIGNING_SECRET = 'forms-deep-edge-secret-key-32bytes!'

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

function makeWizardForm(steps: FormStep[], fields: FormFieldDefinition[], useSettingsSteps = false): FormDefinition {
  return {
    id: 1,
    uuid: 'form-uuid-wizard-1',
    siteId: null,
    name: 'Wizard Form',
    handle: 'wizard-form',
    status: 'active',
    settings: useSettingsSteps ? { steps } : {},
    fields,
    ...(useSettingsSteps ? {} : { steps }),
  }
}

describe('@stacksjs/forms deep edge cases — multi-step wizard', () => {
  const steps: FormStep[] = [
    { id: 'account', title: 'Account', fields: ['plan', 'email'] },
    {
      id: 'company',
      title: 'Company Info',
      fields: ['company_name', 'vat_number'],
      condition: { action: 'show', logic: 'all', rules: [{ field: 'plan', op: 'eq', value: 'business' }] },
    },
    {
      id: 'enterprise',
      title: 'Enterprise SLA',
      fields: ['seats'],
      condition: {
        action: 'show',
        logic: 'all',
        rules: [
          { field: 'plan', op: 'eq', value: 'business' },
          { field: 'company_name', op: 'not_empty' },
        ],
      },
    },
    { id: 'confirm', title: 'Confirm', fields: ['agree'] },
  ]

  const fields: FormFieldDefinition[] = [
    makeField({ name: 'plan', type: 'select', required: true, position: 0, options: { choices: [{ label: 'Personal', value: 'personal' }, { label: 'Business', value: 'business' }] } }),
    makeField({ name: 'email', type: 'email', required: true, position: 1 }),
    makeField({ name: 'company_name', type: 'text', required: true, position: 2 }),
    makeField({
      name: 'vat_number',
      type: 'text',
      required: true,
      position: 3,
      conditions: { action: 'show', logic: 'all', rules: [{ field: 'plan', op: 'eq', value: 'business' }] },
    }),
    makeField({ name: 'seats', type: 'number', required: true, position: 4, options: { min: 10 } }),
    makeField({ name: 'agree', type: 'checkbox', required: true, position: 5 }),
  ]

  const form = makeWizardForm(steps, fields)

  test('conditional step skipping, forward/back navigation, and settings.steps fallback', () => {
    const viaSettings = makeWizardForm(steps, fields, true)
    expect(resolveFormSteps(viaSettings)).toHaveLength(4)
    expect(isStepVisible(steps[1]!, { plan: 'personal' })).toBe(false)
    expect(isStepVisible(steps[1]!, { plan: 'business' })).toBe(true)

    // Personal plan skips BOTH company (1) and enterprise (2), jumping 0 -> 3 and back 3 -> 0
    expect(activeFormSteps(form, { plan: 'personal' }).map(s => s.id)).toEqual(['account', 'confirm'])

    const s0Personal = validateFormStep(form, 0, { plan: 'personal', email: 'a@b.com' })
    expect(s0Personal.ok).toBe(true)
    if (s0Personal.ok) {
      expect(s0Personal.skipped).toBe(false)
      expect(s0Personal.nextStepIndex).toBe(3)
      expect(s0Personal.prevStepIndex).toBeNull()
    }

    // Validating hidden step directly marks skipped: true, discards its values, and resolves next/prev visible
    const s1Hidden = validateFormStep(form, 1, { plan: 'personal', company_name: 'Smuggled' })
    expect(s1Hidden).toEqual({
      ok: true,
      stepIndex: 1,
      stepId: 'company',
      skipped: true,
      values: {},
      nextStepIndex: 3,
      prevStepIndex: 0,
    })

    // Back navigation from step 3 jumps straight back to step 0 when 1 & 2 are hidden
    const s3Personal = validateFormStep(form, 3, { plan: 'personal', email: 'a@b.com', agree: true })
    expect(s3Personal.ok).toBe(true)
    if (s3Personal.ok) {
      expect(s3Personal.prevStepIndex).toBe(0)
      expect(s3Personal.nextStepIndex).toBeNull()
    }

    // Business plan activates company (1); once company_name is set, enterprise (2) activates too
    const s0Biz = validateFormStep(form, 0, { plan: 'business', email: 'cto@acme.com' })
    expect(s0Biz.ok).toBe(true)
    if (s0Biz.ok)
      expect(s0Biz.nextStepIndex).toBe(1)

    const s1Biz = validateFormStep(form, 1, { plan: 'business', email: 'cto@acme.com', company_name: 'Acme', vat_number: 'EU123' })
    expect(s1Biz.ok).toBe(true)
    if (s1Biz.ok) {
      expect(s1Biz.nextStepIndex).toBe(2)
      expect(s1Biz.prevStepIndex).toBe(0)
    }
  })

  test('step validation blocks invalid inputs, rejects out-of-bounds indices, reserved names, and cyclic field conditions', () => {
    // Out-of-bounds / non-integer step indices
    for (const badIndex of [-1, 4, 99, 1.5, Number.NaN]) {
      const res = validateFormStep(form, badIndex, {})
      expect(res.ok).toBe(false)
      if (!res.ok)
        expect(res.errors._form).toBe('Invalid form step index.')
    }

    // Empty steps array rejects index 0
    const noSteps = makeWizardForm([], fields)
    expect(validateFormStep(noSteps, 0, {}).ok).toBe(false)

    // Step validation blocking on missing required / invalid email / below min
    const badStep0 = validateFormStep(form, 0, { plan: 'business', email: 'not-an-email' })
    expect(badStep0.ok).toBe(false)
    if (!badStep0.ok)
      expect(badStep0.errors.email).toBeDefined()

    const badStep2 = validateFormStep(form, 2, { plan: 'business', company_name: 'Acme', seats: 5 })
    expect(badStep2.ok).toBe(false)
    if (!badStep2.ok)
      expect(badStep2.errors.seats).toBeDefined()

    // Reserved field name (__proto__ / constructor) rejected safely
    const reservedForm = makeWizardForm(
      [{ id: 's0', title: 'S0', fields: ['__proto__'] }],
      [makeField({ name: '__proto__' })],
    )
    const reservedRes = validateFormStep(reservedForm, 0, {})
    expect(reservedRes.ok).toBe(false)
    if (!reservedRes.ok)
      expect(reservedRes.errors._form).toContain('invalid field name')

    // Cyclic field conditions caught gracefully instead of crashing
    const cyclicForm = makeWizardForm(
      [{ id: 's0', title: 'S0', fields: ['a', 'b'] }],
      [
        makeField({ name: 'a', conditions: { action: 'show', logic: 'all', rules: [{ field: 'b', op: 'eq', value: '1' }] } }),
        makeField({ name: 'b', conditions: { action: 'show', logic: 'all', rules: [{ field: 'a', op: 'eq', value: '1' }] } }),
      ],
    )
    const cyclicRes = validateFormStep(cyclicForm, 0, {})
    expect(cyclicRes.ok).toBe(false)
    if (!cyclicRes.ok)
      expect(cyclicRes.errors._form).toContain('invalid field conditions')
  })

  test('draft save/resume, step reset, expiry boundary, tampering, and form mismatch', async () => {
    const store = new InMemoryFormDraftStore()
    const t0 = 1_700_000_000_000

    expect(() => createFormDraftToken({ formUuid: '' }, SIGNING_SECRET)).toThrow(TypeError)
    expect(() => createFormDraftToken({ formUuid: 'u1', expiresAt: 0 }, SIGNING_SECRET)).toThrow(RangeError)

    const saved = await saveFormDraft(store, {
      formUuid: 'form-A',
      stepIndex: 2,
      values: { plan: 'business', email: 'a@b.com' },
      ttlMs: 60_000,
      nowMs: t0,
    }, SIGNING_SECRET)

    // Resume merges updated step and supports resetting stepIndex back to 0 (requires verified resumeToken)
    const updated = await saveFormDraft(store, {
      draftId: saved.draftId,
      resumeToken: saved.token,
      formUuid: 'form-A',
      stepIndex: 0,
      values: { plan: 'personal' },
      ttlMs: 60_000,
      nowMs: t0 + 1000,
    }, SIGNING_SECRET)
    expect(updated.draftId).toBe(saved.draftId)

    const resumed = await resumeFormDraft(store, updated.token, {
      formUuid: 'form-A',
      secret: SIGNING_SECRET,
      nowMs: t0 + 61_000, // exact expiry boundary is valid
    })
    expect(resumed.ok).toBe(true)
    if (resumed.ok) {
      expect(resumed.draft.stepIndex).toBe(0)
      expect(resumed.draft.values).toEqual({ plan: 'personal', email: 'a@b.com' })
      expect(resumed.draft.createdAt).toBe(t0)
      expect(resumed.draft.updatedAt).toBe(t0 + 1000)
    }

    // Form mismatch, expired, tampered, deleted (reset/cleared)
    expect(await resumeFormDraft(store, updated.token, { formUuid: 'form-B', secret: SIGNING_SECRET, nowMs: t0 + 2000 }))
      .toEqual({ ok: false, reason: 'form_mismatch' })
    expect(await resumeFormDraft(store, updated.token, { formUuid: 'form-A', secret: SIGNING_SECRET, nowMs: t0 + 61_001 }))
      .toEqual({ ok: false, reason: 'expired' })
    expect(verifyFormDraftToken(`${updated.token}tamper`, { secret: SIGNING_SECRET, nowMs: t0 + 2000 }))
      .toEqual({ ok: false, reason: 'invalid' })

    store.delete(saved.draftId)
    expect(await resumeFormDraft(store, updated.token, { formUuid: 'form-A', secret: SIGNING_SECRET, nowMs: t0 + 2000 }))
      .toEqual({ ok: false, reason: 'not_found' })
  })
})

describe('@stacksjs/forms deep edge cases — conditions & spam', () => {
  test('evaluateConditions & visibleFields handle chained dependencies, blank numeric guards, prototype safety, and cycles', () => {
    // Regression: empty string / whitespace / null / boolean must NOT satisfy numeric gt/lt as 0
    const lt18 = { action: 'show' as const, logic: 'all' as const, rules: [{ field: 'age', op: 'lt' as const, value: 18 }] }
    const gtNeg = { action: 'show' as const, logic: 'all' as const, rules: [{ field: 'age', op: 'gt' as const, value: -5 }] }
    for (const blank of ['', '   ', null, undefined, false, true, 'abc']) {
      expect(evaluateConditions(lt18, { age: blank })).toBe(false)
      expect(evaluateConditions(gtNeg, { age: blank })).toBe(false)
    }
    expect(evaluateConditions(lt18, { age: 0 })).toBe(true)
    expect(evaluateConditions(lt18, { age: '17' })).toBe(true)
    expect(evaluateConditions(lt18, { age: 18 })).toBe(false)

    // Prototype properties like toString are ignored via Object.hasOwn
    expect(evaluateConditions({
      action: 'show',
      logic: 'all',
      rules: [{ field: 'toString', op: 'not_empty' }],
    }, {})).toBe(false)

    // Multi-level reverse-ordered chain C -> B -> A: hiding A cascades to hide B and C even if B has a value
    const chain = [
      makeField({ name: 'c', position: 3, conditions: { action: 'show', logic: 'all', rules: [{ field: 'b', op: 'eq', value: 'yes' }] } }),
      makeField({ name: 'b', position: 2, conditions: { action: 'show', logic: 'all', rules: [{ field: 'a', op: 'eq', value: 'on' }] } }),
      makeField({ name: 'a', position: 1 }),
    ]
    expect(visibleFields(chain, { a: 'on', b: 'yes' }).map(f => f.name)).toEqual(['a', 'b', 'c'])
    expect(visibleFields(chain, { a: 'off', b: 'yes' }).map(f => f.name)).toEqual(['a'])

    // Self-cycle throws RangeError
    expect(() => visibleFields([
      makeField({ name: 'self', conditions: { action: 'show', logic: 'all', rules: [{ field: 'self', op: 'empty' }] } }),
    ], {})).toThrow(RangeError)
  })

  test('spam detection enforces honeypot, timing thresholds, link-in-name, signed render timestamps, and mocked Turnstile', async () => {
    // Honeypot & missing fields
    expect(checkSubmissionSpam({ honeypot: 'bot@spam.io', renderedAtMs: 5000 })).toBe('honeypot')
    expect(checkSubmissionSpam({ honeypot: '   ', renderedAtMs: 5000 })).toBeNull()
    expect(checkSubmissionSpam({}, { requireFields: true })).toBe('missing_fields')
    expect(checkSubmissionSpam({ honeypot: '', renderedAtMs: 5000 }, { requireFields: true })).toBeNull()

    // Timing thresholds (exact boundary 3000ms passes; 2999ms fails; 0 disables)
    expect(checkSubmissionSpam({ renderedAtMs: 2999 })).toBe('too_fast')
    expect(checkSubmissionSpam({ renderedAtMs: 3000 })).toBeNull()
    expect(checkSubmissionSpam({ renderedAtMs: '1500' })).toBe('too_fast')
    expect(checkSubmissionSpam({ renderedAtMs: 100 }, { minSubmitSeconds: 0 })).toBeNull()

    // Link in name
    expect(nameContainsLink('Visit https://spam.example')).toBe(true)
    expect(nameContainsLink('bit.ly/promo')).toBe(true)
    expect(nameContainsLink('Dr. Jane O. Smith')).toBe(false)
    expect(checkSubmissionSpam({ names: ['Alice', 'www.evil.com'], renderedAtMs: 5000 })).toBe('link_in_name')
    expect(checkSubmissionSpam({ names: ['www.evil.com'], renderedAtMs: 5000 }, { rejectLinksInNames: false })).toBeNull()

    // Signed render timestamp boundaries
    const t0 = 1_700_000_000_000
    expect(() => signFormRenderTimestamp(-1, SIGNING_SECRET)).toThrow(RangeError)
    const token = signFormRenderTimestamp(t0, SIGNING_SECRET)

    expect(verifyFormRenderTimestamp(token, { secret: SIGNING_SECRET, nowMs: t0 - 1 })).toMatchObject({ ok: false, reason: 'future' })
    expect(verifyFormRenderTimestamp(token, { secret: SIGNING_SECRET, nowMs: t0 + 2999 })).toMatchObject({ ok: false, reason: 'too_fast' })
    expect(verifyFormRenderTimestamp(token, { secret: SIGNING_SECRET, nowMs: t0 + 3000 })).toEqual({ ok: true, renderedAtMs: t0, elapsedMs: 3000 })
    expect(verifyFormRenderTimestamp(token, { secret: SIGNING_SECRET, nowMs: t0 + 24 * 60 * 60 * 1000 + 1 })).toMatchObject({ ok: false, reason: 'expired' })
    expect(verifyFormRenderTimestamp(`${token}x`, { secret: SIGNING_SECRET, nowMs: t0 + 5000 })).toEqual({ ok: false, reason: 'invalid' })

    // Turnstile verifier with mocked fetch (zero network calls)
    expect(await verifyTurnstileToken('', { secret: 'sec' })).toEqual({ ok: false, errorCodes: ['missing-input-response'] })
    expect(await verifyTurnstileToken('tok', { secret: '' })).toEqual({ ok: false, errorCodes: ['missing-input-secret'] })
    const okRes = await verifyTurnstileToken('tok', {
      secret: 'sec',
      remoteIp: '1.2.3.4',
      fetch: (async () => new Response(JSON.stringify({ success: true, hostname: 'example.com' }), { status: 200 })) as unknown as typeof fetch,
    })
    expect(okRes).toEqual({ ok: true, hostname: 'example.com' })

    const errRes = await verifyTurnstileToken('tok', {
      secret: 'sec',
      fetch: (async () => new Response('fail', { status: 503 })) as unknown as typeof fetch,
    })
    expect(errRes).toEqual({ ok: false, errorCodes: ['http-503'] })
  })
})

test('overlapping autosaves merge answers from both steps', async () => {
  const store = new InMemoryFormDraftStore()
  const initial = { formUuid: 'signup', stepIndex: 0, values: { plan: 'personal' } }
  const saved = await saveFormDraft(store, initial, SIGNING_SECRET)
  const update = { ...initial, resumeToken: saved.token }
  await Promise.all([
    saveFormDraft(store, { ...update, values: { name: 'Ada' } }, SIGNING_SECRET),
    saveFormDraft(store, { ...update, stepIndex: 1, values: { city: 'London' } }, SIGNING_SECRET),
  ])
  const resumed = await resumeFormDraft(store, saved.token, { secret: SIGNING_SECRET })
  expect(resumed.ok && resumed.draft.values).toEqual({ plan: 'personal', name: 'Ada', city: 'London' })
})

test('invalid draft expiration leaves the last successful autosave intact', async () => {
  const store = new InMemoryFormDraftStore()
  const initial = { formUuid: 'signup', stepIndex: 0, values: { plan: 'personal' } }
  const saved = await saveFormDraft(store, initial, SIGNING_SECRET)
  await expect(saveFormDraft(store, {
    ...initial, values: { plan: 'business' }, resumeToken: saved.token, ttlMs: Infinity,
  }, SIGNING_SECRET)).rejects.toThrow(RangeError)
  const resumed = await resumeFormDraft(store, saved.token, { secret: SIGNING_SECRET })
  expect(resumed.ok && resumed.draft.values).toEqual(initial.values)
})

test('a stale answer from a skipped step cannot open another step or require a field', () => {
  const condition: FormStep['condition'] = { action: 'show', logic: 'all', rules: [{ field: 'company', op: 'not_empty' }] }
  const form = makeWizardForm([
    { id: 'start', title: 'Start', fields: ['plan'] },
    { id: 'business', title: 'Business', fields: ['company'], condition: {
      action: 'show', logic: 'all', rules: [{ field: 'plan', op: 'eq', value: 'business' }],
    } },
    { id: 'tax', title: 'Tax', fields: ['tax'], condition },
    { id: 'end', title: 'End', fields: ['seats'] },
  ], [
    makeField({ name: 'plan' }), makeField({ name: 'company' }), makeField({ name: 'tax' }),
    makeField({ name: 'seats', conditions: condition, required: true }),
  ])
  const values = { plan: 'personal', company: 'Old Company' }
  expect(validateFormStep(form, 0, values)).toMatchObject({ ok: true, nextStepIndex: 3 })
  expect(activeFormSteps(form, values).map(step => step.id)).toEqual(['start', 'end'])
  expect(validateFormStep(form, 3, values)).toMatchObject({ ok: true, prevStepIndex: 0 })
})

test('in-memory draft answers stay unchanged until explicitly saved', async () => {
  const store = new InMemoryFormDraftStore()
  const choices = ['red']
  const saved = await saveFormDraft(store, {
    formUuid: 'signup', stepIndex: 0, values: { choices },
  }, SIGNING_SECRET)
  choices.push('blue')
  const first = await resumeFormDraft(store, saved.token, { secret: SIGNING_SECRET })
  expect(first.ok && first.draft.values.choices).toEqual(['red'])
  if (first.ok && Array.isArray(first.draft.values.choices)) first.draft.values.choices.push('green')
  const second = await resumeFormDraft(store, saved.token, { secret: SIGNING_SECRET })
  expect(second.ok && second.draft.values.choices).toEqual(['red'])

  const pending = saveFormDraft(store, {
    formUuid: 'signup', stepIndex: 1, values: { choices }, resumeToken: saved.token,
  }, SIGNING_SECRET)
  choices.push('purple')
  const updated = await pending
  const third = await resumeFormDraft(store, updated.token, { secret: SIGNING_SECRET })
  expect(third.ok && third.draft.values.choices).toEqual(['red', 'blue'])
})

test('updating an evicted draft reports the missing answers without evicting another draft', async () => {
  const store = new InMemoryFormDraftStore({ maxEntries: 1 })
  const input = { formUuid: 'signup', stepIndex: 0, values: { plan: 'personal' } }
  const first = await saveFormDraft(store, input, SIGNING_SECRET)
  const second = await saveFormDraft(store, input, SIGNING_SECRET)
  await expect(saveFormDraft(store, {
    ...input, resumeToken: first.token, values: { name: 'Grace' },
  }, SIGNING_SECRET)).rejects.toThrow(/not found/)
  expect((await resumeFormDraft(store, second.token, { secret: SIGNING_SECRET })).ok).toBe(true)
})
