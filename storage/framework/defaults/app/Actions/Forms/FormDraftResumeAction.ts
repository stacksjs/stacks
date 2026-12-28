import { Action } from '@stacksjs/actions/runtime'
import { loadFormByUuid, resumeFormDraft } from '@stacksjs/forms'
import { response } from '@stacksjs/router'
import { requestHost, resolveSiteByHost, sitesOptions } from '@stacksjs/sites'
import { getFormDraftStore } from './draft-store'

interface DraftResumeRequest {
  headers?: Headers | Record<string, string>
  params?: Record<string, string | undefined>
  param?: (name: string) => string | undefined
  get?: (name: string) => unknown
  input?: (name: string) => unknown
  url?: string
  body?: unknown
  json?: () => Promise<unknown>
}

async function siteIdForRequest(request: DraftResumeRequest): Promise<number | null | undefined> {
  const options = sitesOptions()
  if (!options.enabled)
    return null

  const headers: Headers = request.headers instanceof Headers
    ? request.headers
    : new Headers(request.headers ?? {})
  const site = await resolveSiteByHost(requestHost(headers, options), undefined, options)
  return site?.id
}

async function readResumeToken(request: DraftResumeRequest | null | undefined): Promise<string> {
  const fromParam = request?.params?.token ?? request?.param?.('token')
  if (typeof fromParam === 'string' && fromParam.trim())
    return fromParam.trim()

  const fromQuery = request?.get?.('token') ?? request?.input?.('token')
  if (typeof fromQuery === 'string' && fromQuery.trim())
    return fromQuery.trim()

  if (typeof request?.url === 'string') {
    try {
      const fromUrl = new URL(request.url).searchParams.get('token')
      if (fromUrl && fromUrl.trim())
        return fromUrl.trim()
    }
    catch { /* ignore malformed URL */ }
  }

  if (request?.body && typeof request.body === 'object' && !(request.body instanceof ReadableStream)) {
    const bodyToken = (request.body as Record<string, unknown>).token
    if (typeof bodyToken === 'string' && bodyToken.trim())
      return bodyToken.trim()
  }

  if (typeof request?.json === 'function') {
    try {
      const parsed = await request.json() as Record<string, unknown> | null
      if (parsed && typeof parsed.token === 'string' && parsed.token.trim())
        return parsed.token.trim()
    }
    catch { /* ignore non-JSON body */ }
  }

  return ''
}

/**
 * Verify a signed draft resume token and return the saved multi-step form
 * wizard state (`step_index`, `values`, `expires_at`).
 */
export default new Action({
  name: 'FormDraftResumeAction',
  description: 'Resume a previously saved multi-step form wizard draft via its signed token',
  method: 'GET',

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

    const token = await readResumeToken(request)
    if (!token)
      return response.json({ message: 'Draft resume token is required.', reason: 'invalid' }, { status: 400 })

    const resumed = await resumeFormDraft(getFormDraftStore(), token, { formUuid: form.uuid })
    if (!resumed.ok) {
      if (resumed.reason === 'expired')
        return response.json({ message: 'This saved form draft has expired.', reason: 'expired' }, { status: 410 })
      if (resumed.reason === 'not_found')
        return response.json({ message: 'Form draft not found.', reason: 'not_found' }, { status: 404 })
      return response.json({ message: 'Invalid draft resume token.', reason: resumed.reason }, { status: 400 })
    }

    return response.json(
      {
        draft_id: resumed.draft.draftId,
        form_uuid: resumed.draft.formUuid,
        step_index: resumed.draft.stepIndex,
        values: resumed.draft.values,
        expires_at: resumed.draft.expiresAt,
        updated_at: resumed.draft.updatedAt,
      },
      { status: 200, headers: { 'Cache-Control': 'private, no-store' } },
    )
  },
})
