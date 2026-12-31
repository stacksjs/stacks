import type { FormDefinition, FormFieldDefinition, FormStep, SubmissionErrors } from './types'
import { Buffer } from 'node:buffer'
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { evaluateConditions, resolveVisibility } from './conditions'
import { isReservedFieldName } from './field-name'
import { resolveFormSigningSecret } from './spam'
import { checkFieldValue, coerceFieldValue } from './validate'

const DRAFT_TOKEN_PREFIX = 'fdr.'
const DEFAULT_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
}

function hmacSign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url')
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length)
    return false

  return timingSafeEqual(bufA, bufB)
}

/** Return the ordered steps configured on a form (top-level `steps` or `settings.steps`). */
export function resolveFormSteps(form: Pick<FormDefinition, 'steps' | 'settings'>): FormStep[] {
  return [...(form.steps ?? form.settings.steps ?? [])]
}

/** Whether a single wizard step is visible for the accumulated form values. */
export function isStepVisible(step: FormStep, values: Readonly<Record<string, unknown>>): boolean {
  return evaluateConditions(step.condition, values)
}

/** All wizard steps that are active (not conditionally skipped) for the given values. */
export function activeFormSteps(form: Pick<FormDefinition, 'steps' | 'settings'> & Partial<Pick<FormDefinition, 'fields'>>, values: Readonly<Record<string, unknown>>): FormStep[] {
  const steps = resolveFormSteps(form)
  return form.fields
    ? resolveVisibility(form.fields, steps, values).steps
    : steps.filter(step => isStepVisible(step, values))
}

function navigation(steps: FormStep[], active: FormStep[], index: number): { nextStepIndex: number | null, prevStepIndex: number | null } {
  const visible = new Set(active)
  const next = steps.findIndex((step, i) => i > index && visible.has(step))
  const prev = steps.findLastIndex((step, i) => i < index && visible.has(step))
  return { nextStepIndex: next < 0 ? null : next, prevStepIndex: prev < 0 ? null : prev }
}

export type ValidateFormStepResult
  = | {
    ok: true
    stepIndex: number
    stepId: string
    skipped: boolean
    values: Record<string, unknown>
    nextStepIndex: number | null
    prevStepIndex: number | null
  }
  | {
    ok: false
    stepIndex: number
    stepId: string
    skipped: false
    errors: SubmissionErrors
  }

/**
 * Validate a single step of a multi-step wizard form.
 *
 * - Evaluates `step.condition` against the accumulated `values`; if the step
 *   is conditionally hidden, marks `skipped: true`, discards values for that
 *   step, and advances `nextStepIndex` to the next visible step.
 * - Otherwise validates only the visible fields listed in `step.fields` while
 *   resolving field conditions against the full `values` (so cross-step
 *   dependencies work).
 */
export function validateFormStep(
  form: FormDefinition,
  stepIndex: number,
  values: Readonly<Record<string, unknown>>,
): ValidateFormStepResult {
  const steps = resolveFormSteps(form)
  if (!Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex >= steps.length) {
    return {
      ok: false,
      stepIndex,
      stepId: '',
      skipped: false,
      errors: { _form: 'Invalid form step index.' },
    }
  }

  const step = steps[stepIndex]!

  if (form.fields.some(field => isReservedFieldName(field.name))) {
    return {
      ok: false,
      stepIndex,
      stepId: step.id,
      skipped: false,
      errors: { _form: 'This form has an invalid field name.' },
    }
  }

  let allVisible: FormFieldDefinition[]
  let active: FormStep[]

  try {
    const resolved = resolveVisibility(form.fields, steps, values)
    allVisible = resolved.fields
    active = resolved.steps
  }
  catch (error) {
    if (!(error instanceof RangeError)) throw error

    return {
      ok: false,
      stepIndex,
      stepId: step.id,
      skipped: false,
      errors: { _form: 'This form has invalid field conditions.' },
    }
  }

  if (!active.includes(step)) {
    return {
      ok: true,
      stepIndex,
      stepId: step.id,
      skipped: true,
      values: {},
      ...navigation(steps, active, stepIndex),
    }
  }

  const stepFieldNames = new Set(step.fields)
  const stepFields = allVisible.filter(field => stepFieldNames.has(field.name))

  const errors: SubmissionErrors = Object.create(null)
  const coerced: Record<string, unknown> = Object.create(null)

  for (const field of stepFields) {
    if (field.type === 'section_break')
      continue

    const raw = Object.hasOwn(values, field.name) ? values[field.name] : undefined
    const problem = checkFieldValue(field, raw, form)

    if (problem) {
      errors[field.name] = problem
      continue
    }

    const emptyMultiselect = field.type === 'multiselect' && Array.isArray(raw) && raw.length === 0
    if (!isBlank(raw) && !emptyMultiselect)
      coerced[field.name] = coerceFieldValue(field, raw)
  }

  if (Object.keys(errors).length > 0) {
    return {
      ok: false,
      stepIndex,
      stepId: step.id,
      skipped: false,
      errors,
    }
  }

  return {
    ok: true,
    stepIndex,
    stepId: step.id,
    skipped: false,
    values: coerced,
    ...navigation(steps, active, stepIndex),
  }
}

export interface FormDraftTokenPayload {
  draftId: string
  formUuid: string
  stepIndex: number
  expiresAt: number
  data?: Record<string, unknown>
}

export interface CreateFormDraftTokenInput {
  formUuid: string
  draftId?: string
  stepIndex?: number
  data?: Record<string, unknown>
  /** Lifetime in ms. Default 7 days. */
  ttlMs?: number
  /** Explicit expiration timestamp (ms since epoch); overrides `ttlMs`. */
  expiresAt?: number
  nowMs?: number
}

export type FormDraftToken = `fdr.${string}`

/** Create an HMAC-SHA256 signed save-and-resume draft token. */
export function createFormDraftToken(input: CreateFormDraftTokenInput, secret?: string): FormDraftToken {
  if (!input.formUuid || typeof input.formUuid !== 'string')
    throw new TypeError('[forms] formUuid is required to create a draft token')

  const key = resolveFormSigningSecret(secret)
  const nowMs = input.nowMs ?? Date.now()
  const expiresAt = input.expiresAt ?? (nowMs + (input.ttlMs ?? DEFAULT_DRAFT_TTL_MS))
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0)
    throw new RangeError('[forms] Draft expiration must be a positive integer timestamp')

  const payload: FormDraftTokenPayload = {
    draftId: input.draftId ?? randomUUID(),
    formUuid: input.formUuid,
    stepIndex: input.stepIndex ?? 0,
    expiresAt,
    ...(input.data !== undefined ? { data: input.data } : {}),
  }
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signature = hmacSign(`${DRAFT_TOKEN_PREFIX}${encoded}`, key)
  return `${DRAFT_TOKEN_PREFIX}${encoded}.${signature}`
}

export interface VerifyFormDraftTokenOptions {
  /** If supplied, requires the token's `formUuid` to match. */
  formUuid?: string
  secret?: string
  nowMs?: number
}

export type VerifyFormDraftFailureReason = 'invalid' | 'expired' | 'form_mismatch'

export type VerifyFormDraftTokenResult
  = | { ok: true, payload: FormDraftTokenPayload }
    | { ok: false, reason: VerifyFormDraftFailureReason }

/** Verify and decode a save-and-resume draft token issued by `createFormDraftToken`. */
export function verifyFormDraftToken(
  token: string,
  options: VerifyFormDraftTokenOptions = {},
): VerifyFormDraftTokenResult {
  if (typeof token !== 'string' || !token.startsWith(DRAFT_TOKEN_PREFIX))
    return { ok: false, reason: 'invalid' }

  const rest = token.slice(DRAFT_TOKEN_PREFIX.length)
  const dot = rest.indexOf('.')
  if (dot <= 0 || dot === rest.length - 1 || rest.indexOf('.', dot + 1) !== -1)
    return { ok: false, reason: 'invalid' }

  const encoded = rest.slice(0, dot)
  const sig = rest.slice(dot + 1)

  let key: string

  try {
    key = resolveFormSigningSecret(options.secret)
  }
  catch {
    return { ok: false, reason: 'invalid' }
  }

  const expected = hmacSign(`${DRAFT_TOKEN_PREFIX}${encoded}`, key)
  if (!constantTimeEquals(sig, expected))
    return { ok: false, reason: 'invalid' }

  let parsed: unknown

  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  }
  catch {
    return { ok: false, reason: 'invalid' }
  }

  if (
    !parsed || typeof parsed !== 'object'
    || typeof (parsed as FormDraftTokenPayload).draftId !== 'string'
    || typeof (parsed as FormDraftTokenPayload).formUuid !== 'string'
    || typeof (parsed as FormDraftTokenPayload).stepIndex !== 'number'
    || typeof (parsed as FormDraftTokenPayload).expiresAt !== 'number'
  ) {
    return { ok: false, reason: 'invalid' }
  }

  const payload = parsed as FormDraftTokenPayload
  const nowMs = options.nowMs ?? Date.now()
  if (nowMs > payload.expiresAt)
    return { ok: false, reason: 'expired' }

  if (options.formUuid !== undefined && payload.formUuid !== options.formUuid)
    return { ok: false, reason: 'form_mismatch' }

  return { ok: true, payload }
}

export interface StoredFormDraft {
  draftId: string
  formUuid: string
  stepIndex: number
  values: Record<string, unknown>
  createdAt: number
  updatedAt: number
  expiresAt: number
}

/** Storage adapter for server-side form draft persistence (DB, Redis, KV, memory). */
export interface FormDraftStore {
  save: (draft: StoredFormDraft) => Promise<void> | void
  get: (draftId: string, nowMs?: number) => Promise<StoredFormDraft | null> | StoredFormDraft | null
  delete: (draftId: string) => Promise<void> | void
}

const DEFAULT_MAX_IN_MEMORY_DRAFTS = 5_000

/** Ready-to-use in-memory `FormDraftStore` with bounded capacity and TTL expiry. */
export class InMemoryFormDraftStore implements FormDraftStore {
  private readonly drafts = new Map<string, StoredFormDraft>()
  private readonly maxEntries: number

  constructor(options: { maxEntries?: number } = {}) {
    const max = options.maxEntries ?? DEFAULT_MAX_IN_MEMORY_DRAFTS
    if (!Number.isFinite(max) || max < 1)
      throw new RangeError('[forms] InMemoryFormDraftStore maxEntries must be a finite number >= 1')

    this.maxEntries = Math.floor(max)
  }

  save(draft: StoredFormDraft): void {
    const snapshot = structuredClone(draft)
    const nowMs = Number.isFinite(draft.updatedAt) ? draft.updatedAt : Date.now()
    if (this.drafts.size >= this.maxEntries)
      this.pruneExpired(nowMs)

    this.drafts.delete(draft.draftId)
    this.drafts.set(draft.draftId, snapshot)

    while (this.drafts.size > this.maxEntries) {
      const oldestKey = this.drafts.keys().next().value
      if (oldestKey === undefined)
        break

      this.drafts.delete(oldestKey)
    }
  }

  get(draftId: string, nowMs: number = Date.now()): StoredFormDraft | null {
    const existing = this.drafts.get(draftId)
    if (!existing)
      return null
    if (nowMs > existing.expiresAt) {
      this.drafts.delete(draftId)
      return null
    }
    return structuredClone(existing)
  }

  delete(draftId: string): void {
    this.drafts.delete(draftId)
  }

  pruneExpired(nowMs: number = Date.now()): number {
    let removed = 0
    for (const [id, draft] of this.drafts) {
      if (nowMs > draft.expiresAt) {
        this.drafts.delete(id)
        removed++
      }
    }
    return removed
  }

  get size(): number {
    return this.drafts.size
  }
}

export class FormDraftNotFoundError extends Error {
  constructor() {
    super('[forms] Draft not found or expired')
  }
}

export interface SaveFormDraftInput {
  formUuid: string
  stepIndex: number
  values: Record<string, unknown>
  draftId?: string
  /** Signed resume token required when updating an existing draft to prevent IDOR hijacking. */
  resumeToken?: string
  ttlMs?: number
  nowMs?: number
}

// Serialize the read/merge/write for one draft within this process. Independent
// workers still need coordination in their shared storage adapter.
const pendingSaves = new WeakMap<FormDraftStore, Map<string, Promise<void>>>()

/** Save (or update) a wizard draft in `store` and return a signed resume token. */
export async function saveFormDraft(
  store: FormDraftStore,
  input: SaveFormDraftInput,
  secret?: string,
): Promise<{ draftId: string, token: string, expiresAt: number }> {
  const nowMs = input.nowMs ?? Date.now()
  const expiresAt = nowMs + (input.ttlMs ?? DEFAULT_DRAFT_TTL_MS)

  let draftId: string

  if (input.draftId !== undefined || input.resumeToken !== undefined) {
    if (!input.resumeToken)
      throw new Error('[forms] A valid resumeToken is required to update an existing draft')

    const verified = verifyFormDraftToken(input.resumeToken, {
      formUuid: input.formUuid,
      secret,
      nowMs,
    })

    if (!verified.ok) {
      if (verified.reason === 'form_mismatch')
        throw new Error('[forms] Draft belongs to a different form')

      throw new Error(`[forms] Invalid or expired resumeToken for draft update (${verified.reason})`)
    }

    if (input.draftId !== undefined && verified.payload.draftId !== input.draftId)
      throw new Error('[forms] resumeToken does not match the specified draftId')

    draftId = verified.payload.draftId
  }
  else {
    draftId = randomUUID()
  }

  // Capture this autosave before a queued predecessor or store lookup yields.
  const { formUuid, stepIndex, resumeToken } = input
  const values = structuredClone(input.values)
  const pending = pendingSaves.get(store) ?? new Map<string, Promise<void>>()
  pendingSaves.set(store, pending)
  const previous = pending.get(draftId)
  const { promise, resolve } = Promise.withResolvers<void>()
  pending.set(draftId, promise)
  try {
    if (previous) await previous
    const existing = resumeToken ? await store.get(draftId, nowMs) : null
    if (resumeToken && (!existing || nowMs > existing.expiresAt))
      throw new FormDraftNotFoundError()
    if (existing && existing.formUuid !== formUuid)
      throw new Error('[forms] Draft belongs to a different form')

    const draft: StoredFormDraft = {
      draftId,
      formUuid,
      stepIndex,
      values: { ...(existing?.values ?? {}), ...values },
      createdAt: existing?.createdAt ?? nowMs,
      updatedAt: nowMs,
      expiresAt,
    }
    const token = createFormDraftToken({
      draftId,
      formUuid,
      stepIndex,
      expiresAt,
      nowMs,
    }, secret)

    await store.save(draft)
    return { draftId, token, expiresAt }
  }
  finally {
    if (pending.get(draftId) === promise) pending.delete(draftId)
    resolve()
  }
}

export type ResumeFormDraftResult
  = | { ok: true, draft: StoredFormDraft }
    | { ok: false, reason: 'invalid' | 'expired' | 'form_mismatch' | 'not_found' }

/** Verify a resume token and load the corresponding draft from `store`. */
export async function resumeFormDraft(
  store: FormDraftStore,
  token: string,
  options: VerifyFormDraftTokenOptions = {},
): Promise<ResumeFormDraftResult> {
  const verified = verifyFormDraftToken(token, options)
  if (!verified.ok)
    return verified

  const nowMs = options.nowMs ?? Date.now()
  const draft = await store.get(verified.payload.draftId, nowMs)
  if (!draft)
    return { ok: false, reason: 'not_found' }

  if (nowMs > draft.expiresAt) {
    await store.delete(draft.draftId)
    return { ok: false, reason: 'expired' }
  }

  if (draft.formUuid !== verified.payload.formUuid)
    return { ok: false, reason: 'form_mismatch' }

  return { ok: true, draft }
}
