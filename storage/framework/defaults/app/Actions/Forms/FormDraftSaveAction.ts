import { Action } from '@stacksjs/actions/runtime'
import {
  loadFormByUuid,
  resolveFormSteps,
  saveFormDraft,
  validateFormStep,
  verifyFormDraftToken,
} from '@stacksjs/forms'
import { response } from '@stacksjs/router'
import { requestHost, resolveSiteByHost, sitesOptions } from '@stacksjs/sites'
import { getFormDraftStore } from './draft-store'

async function siteIdForRequest(request: any): Promise<number | null | undefined> {
  const options = sitesOptions()
  if (!options.enabled)
    return null

  const headers: Headers = request.headers instanceof Headers
    ? request.headers
    : new Headers(request.headers ?? {})
  const site = await resolveSiteByHost(requestHost(headers, options), undefined, options)
  return site?.id
}

async function readJsonBody(request: any): Promise<Record<string, unknown>> {
  if (typeof request?.all === 'function') {
    const all = request.all()
    if (all && typeof all === 'object')
      return all as Record<string, unknown>
  }
  if (request?.body && typeof request.body === 'object' && !(request.body instanceof ReadableStream))
    return request.body as Record<string, unknown>
  if (typeof request?.json === 'function') {
    try {
      const parsed = await request.json()
      if (parsed && typeof parsed === 'object')
        return parsed as Record<string, unknown>
    }
    catch {
      return {}
    }
  }
  return {}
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

    const body = await readJsonBody(request)
    const rawStepIndex = body.stepIndex ?? body.step_index ?? 0
    const stepIndex = Number.isInteger(Number(rawStepIndex)) && Number(rawStepIndex) >= 0
      ? Number(rawStepIndex)
      : 0

    const rawValues = body.values ?? body.data
    const values: Record<string, unknown> = rawValues && typeof rawValues === 'object' && !Array.isArray(rawValues)
      ? rawValues as Record<string, unknown>
      : {}

    let draftId: string | undefined
    const existingToken = typeof body.token === 'string' && body.token.trim() ? body.token.trim() : undefined
    if (existingToken) {
      const verified = verifyFormDraftToken(existingToken, { formUuid: form.uuid })
      if (!verified.ok) {
        const status = verified.reason === 'expired' ? 410 : 400
        return response.json({ message: 'Invalid or expired draft token.', reason: verified.reason }, { status })
      }
      draftId = verified.payload.draftId
    }

    const shouldValidateStep = body.validateStep === true || body.validate_step === true
    if (shouldValidateStep && resolveFormSteps(form).length > 0) {
      const validation = validateFormStep(form, stepIndex, values)
      if (!validation.ok) {
        return response.json({ errors: validation.errors, step_index: stepIndex }, { status: 422 })
      }
    }

    const ttlMs = typeof body.ttlMs === 'number' && Number.isFinite(body.ttlMs) && body.ttlMs > 0
      ? body.ttlMs
      : undefined

    const saved = await saveFormDraft(getFormDraftStore(), {
      formUuid: form.uuid,
      stepIndex,
      values,
      draftId,
      ttlMs,
    })

    return response.json(
      {
        draft_id: saved.draftId,
        token: saved.token,
        step_index: stepIndex,
        expires_at: saved.expiresAt,
      },
      { status: 201, headers: { 'Cache-Control': 'private, no-store' } },
    )
  },
})
