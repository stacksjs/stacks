import { Buffer } from 'node:buffer'
import { Action } from '@stacksjs/actions/runtime'
import {
  FormDraftNotFoundError,
  loadFormByUuid,
  resolveFormSteps,
  saveFormDraft,
  validateFormStep,
  verifyFormDraftToken,
} from '@stacksjs/forms'
import { rateLimit, response } from '@stacksjs/router'
import { requestHost, resolveSiteByHost, sitesOptions } from '@stacksjs/sites'
import { InputValidationError, parseBooleanInput, parseObjectInput } from '@stacksjs/validation/input'
import { getFormDraftStore } from './draft-store'

export const MAX_FORM_DRAFT_TTL_MS = 7 * 86_400_000
export const MAX_FORM_DRAFT_VALUES_BYTES = 64 * 1024

interface DraftSaveRequest {
  headers?: Headers | Record<string, string>
  all?: () => unknown
  body?: unknown
  json?: () => Promise<unknown>
}

async function siteIdForRequest(request: DraftSaveRequest): Promise<number | null | undefined> {
  const options = sitesOptions()
  if (!options.enabled)
    return null

  const headers: Headers = request.headers instanceof Headers
    ? request.headers
    : new Headers(request.headers ?? {})
  const site = await resolveSiteByHost(requestHost(headers, options), undefined, options)
  return site?.id
}

async function readJsonBody(request: DraftSaveRequest | null | undefined): Promise<unknown> {
  if (typeof request?.all === 'function')
    return request.all()
  if (request?.body && typeof request.body === 'object' && !(request.body instanceof ReadableStream))
    return request.body
  try {
    return typeof request?.json === 'function' ? await request.json() : null
  }
  catch {
    return null
  }
}

// The forms package serializes the merge/write. Keep the action's preceding
// read and validation in order too, so concurrent patches see the same state
// that will be merged. Across workers the store still needs coordination.
const pendingUpdates = new Map<string, Promise<void>>()

async function withDraftUpdate<T>(draftId: string | undefined, run: () => Promise<T>): Promise<T> {
  if (!draftId)
    return run()

  const previous = pendingUpdates.get(draftId)
  const { promise, resolve } = Promise.withResolvers<void>()
  pendingUpdates.set(draftId, promise)
  try {
    if (previous) await previous
    return await run()
  }
  finally {
    if (pendingUpdates.get(draftId) === promise) pendingUpdates.delete(draftId)
    resolve()
  }
}

/**
 * Save (or update) an in-progress multi-step wizard form draft and return a
 * signed resume token.
 */
export default new Action({
  name: 'FormDraftSaveAction',
  description: 'Save a multi-step form wizard draft and issue a signed resume token',
  method: 'POST',

  async handle(request: RequestInstance) {
    const req = request as unknown as {
      params?: Record<string, string>
      param?: (key: string) => string | undefined
    }
    const siteId = await siteIdForRequest(request)
    if (siteId === undefined)
      return response.notFound('Form not found')

    const uuid = String(req.params?.uuid ?? req.param?.('uuid') ?? '').trim()
    const form = await loadFormByUuid(uuid, siteId)
    if (!form || form.status === 'draft')
      return response.notFound('Form not found')

    if (form.status !== 'active')
      return response.json({ message: 'This form is not accepting responses.' }, { status: 409 })

    // Enforce opensAt / closesAt schedule windows so closed/unopened forms cannot accept drafts.
    const nowMs = Date.now()
    if (form.settings?.opensAt) {
      const opensAtMs = form.settings.opensAt instanceof Date
        ? form.settings.opensAt.getTime()
        : Date.parse(String(form.settings.opensAt))
      if (Number.isFinite(opensAtMs) && nowMs < opensAtMs)
        return response.json({ message: 'This form is not open yet.' }, { status: 409 })
    }
    if (form.settings?.closesAt) {
      const closesAtMs = form.settings.closesAt instanceof Date
        ? form.settings.closesAt.getTime()
        : Date.parse(String(form.settings.closesAt))
      if (Number.isFinite(closesAtMs) && nowMs > closesAtMs)
        return response.json({ message: 'This form is closed.' }, { status: 409 })
    }

    // Rate-limit draft writes per form to prevent draft-eviction flooding.
    try {
      await rateLimit(`form-draft-save:${form.uuid}`, 30).per('minute')
    }
    catch (rlErr: unknown) {
      const status = (rlErr as { status?: number })?.status
      if (status === 429)
        return response.json({ message: 'Too many draft save requests. Please slow down.' }, { status: 429 })
    }

    let body: Record<string, unknown>
    let patch: Record<string, unknown>
    let shouldValidateStep: boolean | undefined
    try {
      body = parseObjectInput(await readJsonBody(request), 'Draft')
      const rawValues = body.values === undefined ? body.data : body.values
      patch = rawValues === undefined ? {} : parseObjectInput(rawValues, 'Draft values')
      shouldValidateStep = parseBooleanInput(body.validateStep ?? body.validate_step, 'validateStep')
    }
    catch (error) {
      if (error instanceof InputValidationError)
        return response.json({ message: error.message }, { status: 422 })
      throw error
    }

    let draftId: string | undefined
    let expiresAt: number | undefined
    const existingToken = typeof body.token === 'string' && body.token.trim() ? body.token.trim() : undefined
    if (existingToken) {
      const verified = verifyFormDraftToken(existingToken, { formUuid: form.uuid })
      if (!verified.ok) {
        const status = verified.reason === 'expired' ? 410 : 400
        return response.json({ message: 'Invalid or expired draft token.', reason: verified.reason }, { status })
      }
      draftId = verified.payload.draftId
      expiresAt = verified.payload.expiresAt
    }

    const store = getFormDraftStore()
    const missingDraft = () => response.json({ message: 'Form draft not found.', reason: 'not_found' }, { status: 404 })
    return withDraftUpdate(draftId, async () => {
      const saveTime = Date.now()
      if (expiresAt !== undefined && saveTime > expiresAt)
        return response.json({ message: 'Invalid or expired draft token.', reason: 'expired' }, { status: 410 })
      const previous = draftId ? await store.get(draftId, saveTime) : null
      if (draftId && (!previous || previous.formUuid !== form.uuid || previous.expiresAt < saveTime))
        return missingDraft()

      const values = { ...previous?.values, ...patch }
      const suppliedStep = body.stepIndex === undefined ? body.step_index : body.stepIndex
      const rawStepIndex = suppliedStep === undefined ? previous?.stepIndex ?? 0 : suppliedStep
      const stepIndex = typeof rawStepIndex === 'string' && /^\d+$/.test(rawStepIndex.trim()) ? Number(rawStepIndex) : rawStepIndex
      const steps = resolveFormSteps(form)
      if (typeof stepIndex !== 'number' || !Number.isSafeInteger(stepIndex) || stepIndex < 0 || stepIndex >= Math.max(1, steps.length))
        return response.json({ errors: { _form: 'Invalid form step index.' }, step_index: rawStepIndex }, { status: 422 })

      let serializedValuesBytes = 0
      try {
        serializedValuesBytes = Buffer.byteLength(JSON.stringify(values), 'utf8')
      }
      catch {
        return response.json({ message: 'Draft values must be JSON-serializable.' }, { status: 400 })
      }
      if (serializedValuesBytes > MAX_FORM_DRAFT_VALUES_BYTES) {
        return response.json(
          { message: `Draft payload exceeds maximum size of ${MAX_FORM_DRAFT_VALUES_BYTES} bytes.` },
          { status: 413 },
        )
      }

      if (shouldValidateStep && steps.length > 0) {
        const validation = validateFormStep(form, stepIndex, values)
        if (!validation.ok) {
          return response.json({ errors: validation.errors, step_index: stepIndex }, { status: 422 })
        }
      }

      const ttlMs = typeof body.ttlMs === 'number' && Number.isFinite(body.ttlMs) && body.ttlMs > 0
        ? Math.min(Math.floor(body.ttlMs), MAX_FORM_DRAFT_TTL_MS)
        : undefined

      let saved
      try {
        saved = await saveFormDraft(store, {
          formUuid: form.uuid,
          stepIndex,
          values: patch,
          nowMs: saveTime,
          draftId,
          resumeToken: existingToken,
          ttlMs,
        })
      }
      catch (error) {
        if (error instanceof FormDraftNotFoundError)
          return missingDraft()
        throw error
      }

      return response.json(
        {
          draft_id: saved.draftId,
          token: saved.token,
          step_index: stepIndex,
          expires_at: saved.expiresAt,
        },
        { status: 201, headers: { 'Cache-Control': 'private, no-store' } },
      )
    })
  },
})
