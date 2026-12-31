import { requestHost, resolveSiteByHost, sitesOptions } from '@stacksjs/sites'
import { response, route } from '@stacksjs/router'

/**
 * Public form endpoints (`@stacksjs/forms`). The admin builder surface is
 * the models' own auth'd `useApi` routes plus the export route below; these
 * two are what a visitor's browser talks to.
 *
 * CSRF: the submit endpoint keeps the default-on double-submit protection.
 * A form rendered by the CMS `form` block lives on the same origin, so the
 * page-seeded cookie + header work exactly like every other public form.
 * (Cross-origin embeds would need a `.skipCsrf()` variant with an Origin
 * allowlist - deliberately not shipped until something needs it.)
 */

async function siteIdForRequest(request: { headers?: Headers | HeadersInit }): Promise<number | null | undefined> {
  const options = sitesOptions()
  if (!options.enabled)
    return null

  const headers: Headers = request.headers instanceof Headers
    ? request.headers
    : new Headers(request.headers ?? {})
  const site = await resolveSiteByHost(requestHost(headers, options), undefined, options)
  return site?.id
}

route.get('/api/forms/{uuid}', async (request) => {
  const { loadFormByUuid, publicDefinition } = await import('@stacksjs/forms')

  const siteId = await siteIdForRequest(request)
  if (siteId === undefined)
    return response.notFound('Form not found')

  const form = await loadFormByUuid(String(request.params?.uuid ?? request.getParam?.('uuid') ?? ''), siteId)
  if (!form || form.status === 'draft')
    return response.notFound('Form not found')

  return response.json(publicDefinition(form))
}).rateLimit(60, 'minute')

/**
 * File uploads for a form's `file` fields.
 *
 * Proxied through the server rather than presigned, because this is where the
 * ceilings in `config/forms.ts` can actually be applied: a presigned policy can
 * express a size cap but not a real type check (S3 sees only the Content-Type
 * the client declared), and a proxied upload works on a local disk too. A
 * public form is not a bulk-upload surface. stacksjs/stacks#2406.
 *
 * The stored path is returned for the submit step, which checks it sits under
 * this form's prefix before accepting it.
 */
route.post('/api/forms/{uuid}/uploads', async (request) => {
  const { checkUpload, fileFieldNamed, formUploadPrefix, loadFormByUuid, malwareUploadRefusal, resolveUploadLimits } = await import('@stacksjs/forms')

  const siteId = await siteIdForRequest(request)
  if (siteId === undefined)
    return response.notFound('Form not found')

  const form = await loadFormByUuid(String(request.params?.uuid ?? request.getParam?.('uuid') ?? ''), siteId)
  if (!form || form.status === 'draft')
    return response.notFound('Form not found')

  // Same gate the submit endpoint applies: a closed form does not take files
  // either, and accepting them would leave orphans nothing ever references.
  if (form.status !== 'active')
    return response.json({ message: 'This form is not accepting responses.' }, { status: 409 })

  const field = fileFieldNamed(form, request.get?.('field') ?? request.input?.('field'))
  if (!field)
    return response.json({ message: 'Unknown upload field.' }, { status: 422 })

  const file = request.file?.('file') as (File & { slice?: File['slice'] }) | null | undefined
  if (!file)
    return response.json({ message: `${field.label} is required.` }, { status: 422 })

  const limits = resolveUploadLimits(field)
  let leadingBytes: Uint8Array | undefined

  if (typeof file.slice === 'function') {
    try {
      leadingBytes = new Uint8Array(await file.slice(0, 32).arrayBuffer())
    }
    catch {
      leadingBytes = undefined
    }
  }

  const rejection = checkUpload(field, { name: file.name, size: file.size, bytes: leadingBytes }, limits)
  if (rejection)
    return response.json({ message: rejection.message }, { status: rejection.status })

  const { Storage } = await import('@stacksjs/storage')
  let stored: { path: string }

  try {
    // Storage.put scans the bytes before writing (stacksjs/stacks#3328).
    stored = await Storage.put(file, {
      ...(limits.disk ? { disk: limits.disk } : {}),
      dir: formUploadPrefix(form),
    })
  }
  catch (error) {
    // A neutral answer for an anonymous visitor: the signature is logged by
    // the scanner, never echoed. Nothing was stored.
    const refusal = malwareUploadRefusal(error, field)
    if (refusal)
      return response.json({ message: refusal.message }, { status: refusal.status })

    throw error
  }

  return response.json({ path: stored.path }, { status: 201 })
}).rateLimit(20, 'minute')

route.post('/api/forms/{uuid}/submissions', async (request) => {
  const { dispatchSubmissionNotifications, loadFormByUuid, submissionIdentity, submitForm } = await import('@stacksjs/forms')

  const siteId = await siteIdForRequest(request)
  if (siteId === undefined)
    return response.notFound('Form not found')

  const form = await loadFormByUuid(String(request.params?.uuid ?? request.getParam?.('uuid') ?? ''), siteId)
  if (!form)
    return response.notFound('Form not found')

  const body = (typeof request.all === 'function' ? request.all() : request.body) ?? {}
  const { _hp, _renderedMs, ...payload } = body as Record<string, unknown>

  const renderedAtMs = typeof _renderedMs === 'number'
    ? _renderedMs
    : (typeof _renderedMs === 'string' && /^\d+$/.test(_renderedMs.trim()) ? Number(_renderedMs.trim()) : undefined)

  const ipValue = typeof request.ip === 'function' ? request.ip() : undefined
  const result = await submitForm(form, payload, {
    ip: ipValue,
    honeypot: typeof _hp === 'string' ? _hp : undefined,
    renderedAtMs,
  })

  if (!result.ok) {
    if (result.status === 422)
      return response.json({ errors: result.errors }, { status: 422 })

    return response.json({ message: result.message }, { status: result.status })
  }

  // Fire-and-forget AFTER the write: a slow mail transport must not hold a
  // parent's phone on a spinner, and a failed one must not undo the answers.
  // The identity lookup belongs inside that chain too. It used to be awaited
  // in the handler, so when it threw - and it always did, selecting a
  // `values` column that has never existed - the visitor got a 500 for an
  // answer that was already saved, and every retry saved another copy.
  if (result.submissionId > 0) {
    void submissionIdentity(result.submissionId)
      .then(identity => dispatchSubmissionNotifications(form, result, identity))
      .catch(() => {})
  }

  return response.json({
    message: result.confirmation ?? 'Thanks - your response was received.',
    status: result.status,
    submission: result.submissionUuid,
    amount_cents: result.amountCents,
    redirect: result.redirect,
  }, { status: 201 })
}).rateLimit(10, 'minute')

// Multi-step form wizard save-and-resume draft endpoints (`@stacksjs/forms`).
route.post('/api/forms/{uuid}/drafts', 'Actions/Forms/FormDraftSaveAction').rateLimit(30, 'minute')
route.get('/api/forms/{uuid}/drafts/{token}', 'Actions/Forms/FormDraftResumeAction').rateLimit(30, 'minute')
route.post('/api/forms/{uuid}/drafts/resume', 'Actions/Forms/FormDraftResumeAction').rateLimit(30, 'minute')
