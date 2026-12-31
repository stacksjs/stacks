import { readTextBody, RequestBodyError } from '@stacksjs/router/body'
import type { ResolvedOAuthProviderConfig } from './oauth-provider'
import {
  OAuthAuthorizationRequestError,
  parseOAuthAuthorizationRequest,
  validateOAuthAuthorizationRequest,
} from './oauth-authorization'
import {
  bindOAuthAuthorizationRequestWorkspace,
  createOAuthAuthorizationRequestSession,
  isOAuthAuthorizationRequestId,
} from './oauth-authorization-requests'
import { loadOAuthAuthorizationClient } from './oauth-client-registration'
import {
  approveOAuthAuthorizationRequestSession,
  denyOAuthAuthorizationRequestSession,
  loadOAuthAuthorizationConsentView,
  OAuthAuthorizationConsentRequestError,
  parseOAuthAuthorizationConsentRequest,
  reuseOAuthAuthorizationRequestSession,
} from './oauth-consent'
import type { OAuthAuthorizationConsentView } from './oauth-consent'
import { oauthAuthorizationBrowserSession } from './oauth-browser-session'
import {
  oauthAuthorizationConsentResponse,
  oauthAuthorizationRequestErrorResponse,
} from './oauth-authorization-response'

export interface BeginOAuthAuthorizationRequestInput {
  provider: ResolvedOAuthProviderConfig
  query: string | URLSearchParams
  browserSessionId: string
}

export interface BegunOAuthAuthorizationRequest {
  /** The only value that login and consent forms need to preserve. */
  requestId: string
}

export interface HandleOAuthAuthorizationConsentRequestInput {
  provider: ResolvedOAuthProviderConfig
  request: Request
  subjectType: string
  subjectId: number
  workspaceId?: string | null
  /** Resolve current workspace authority only after an approval is parsed. */
  resolveWorkspaceId?: () => Promise<string | null>
}

export interface OAuthAuthorizationPageIdentity {
  /** Display-only signed-in identity, such as a name or email address. */
  label: string
  /** Display-only workspace name. Authority stays in server-side state. */
  workspaceLabel?: string | null
}

export interface OAuthAuthorizationPageSubject {
  type: string
  id: number
  workspaceId?: string | null
  /** Recheck current workspace authority before remembered consent is reused. */
  resolveWorkspaceId?: () => Promise<string | null>
}

export interface OAuthAuthorizationConsentPageContext {
  consent: OAuthAuthorizationConsentView
  signedInIdentity: string
  selectedWorkspace: string | null
  consentAction: string
  csrfToken: string
}

export interface OAuthAuthorizationPageDependencies {
  begin?: typeof beginOAuthAuthorizationRequest
  loadConsent?: typeof loadOAuthAuthorizationConsentView
  reuseConsent?: typeof reuseOAuthAuthorizationRequestSession
  render: (view: string, context: OAuthAuthorizationConsentPageContext) => Promise<string>
}

export interface HandleOAuthAuthorizationPageRequestInput {
  provider: ResolvedOAuthProviderConfig
  request: Request
  /** Null until ordinary login and any required 2FA have completed. */
  identity: OAuthAuthorizationPageIdentity | null
  /** Server-derived authority used only for remembered-consent checks. */
  subject?: OAuthAuthorizationPageSubject | null
  /** Router-seeded CSRF proof, required only when rendering the form. */
  csrfToken?: string
  dependencies: OAuthAuthorizationPageDependencies
}

const LOCAL_ERROR_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json; charset=utf-8',
  'Pragma': 'no-cache',
  'Referrer-Policy': 'no-referrer',
} as const

const PAGE_SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "frame-ancestors 'none'",
  'Pragma': 'no-cache',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
} as const

function localAuthorizationError(status: number): Response {
  return new Response(JSON.stringify({ error: 'invalid_request' }), {
    status,
    headers: LOCAL_ERROR_HEADERS,
  })
}

function pageResponse(body: BodyInit | null, status: number, cookie: string, headers?: HeadersInit): Response {
  return new Response(body, {
    status,
    headers: {
      ...PAGE_SECURITY_HEADERS,
      'Set-Cookie': cookie,
      ...headers,
    },
  })
}

function resumedAuthorizationRequestId(params: URLSearchParams): string | null | undefined {
  const values = params.getAll('request_id')
  if (!values.length)
    return undefined
  if (values.length !== 1 || [...params.keys()].some(name => name !== 'request_id'))
    return null

  return isOAuthAuthorizationRequestId(values[0]!) ? values[0]! : null
}

/**
 * Start or resume the browser authorization page without registering a route.
 *
 * Login receives only a local resume URL carrying the opaque request handle.
 * Callback, PKCE, client state, subject, and workspace authority remain in the
 * database record bound to the HttpOnly browser-session cookie.
 */
export async function handleOAuthAuthorizationPageRequest(
  input: HandleOAuthAuthorizationPageRequestInput,
): Promise<Response> {
  if (input.request.method !== 'GET')
    return localAuthorizationError(405)

  const browser = oauthAuthorizationBrowserSession(input.request, input.provider)
  const url = new URL(input.request.url)
  const resumed = resumedAuthorizationRequestId(url.searchParams)
  if (resumed === null)
    return pageResponse(JSON.stringify({ error: 'invalid_request' }), 400, browser.cookie, { 'Content-Type': 'application/json; charset=utf-8' })

  let requestId = resumed

  if (requestId === undefined) {
    try {
      const begin = input.dependencies.begin ?? beginOAuthAuthorizationRequest
      requestId = (await begin({
        provider: input.provider,
        query: url.searchParams,
        browserSessionId: browser.id,
      })).requestId
    }
    catch (error) {
      if (!(error instanceof OAuthAuthorizationRequestError))
        throw error

      const protocol = oauthAuthorizationRequestErrorResponse(error, input.provider.issuer)
      if (!protocol)
        return pageResponse(JSON.stringify({ error: 'invalid_request' }), 400, browser.cookie, { 'Content-Type': 'application/json; charset=utf-8' })

      const headers = new Headers(protocol.headers)
      headers.set('Set-Cookie', browser.cookie)
      return new Response(protocol.body, { status: protocol.status, headers })
    }
  }

  if (input.identity && input.subject && input.provider.consent.resolveWorkspace) {
    const bound = await bindOAuthAuthorizationRequestWorkspace(
      requestId,
      browser.id,
      input.subject.workspaceId ?? null,
    )
    if (!bound)
      return pageResponse(JSON.stringify({ error: 'invalid_request' }), 400, browser.cookie, { 'Content-Type': 'application/json; charset=utf-8' })
  }

  if (input.identity && input.subject && input.provider.consent.rememberFor > 0) {
    try {
      const reuseConsent = input.dependencies.reuseConsent ?? reuseOAuthAuthorizationRequestSession
      const reused = await reuseConsent({
        provider: input.provider,
        requestId,
        browserSessionId: browser.id,
        subjectType: input.subject.type,
        subjectId: input.subject.id,
        workspaceId: input.subject.workspaceId,
        resolveWorkspaceId: input.subject.resolveWorkspaceId,
      })

      if (reused) {
        if (!reused.ok)
          return pageResponse(JSON.stringify({ error: 'invalid_request' }), 400, browser.cookie, { 'Content-Type': 'application/json; charset=utf-8' })

        const protocol = oauthAuthorizationConsentResponse(reused.value, input.provider.issuer)
        const headers = new Headers(protocol.headers)
        headers.set('Set-Cookie', browser.cookie)
        return new Response(protocol.body, { status: protocol.status, headers })
      }
    }
    catch (error) {
      if (!(error instanceof OAuthAuthorizationRequestError))
        throw error

      const protocol = oauthAuthorizationRequestErrorResponse(error, input.provider.issuer)
      if (!protocol)
        return pageResponse(JSON.stringify({ error: 'invalid_request' }), 400, browser.cookie, { 'Content-Type': 'application/json; charset=utf-8' })

      const headers = new Headers(protocol.headers)
      headers.set('Set-Cookie', browser.cookie)
      return new Response(protocol.body, { status: protocol.status, headers })
    }
  }

  const loadConsent = input.dependencies.loadConsent ?? loadOAuthAuthorizationConsentView
  const consent = await loadConsent({
    provider: input.provider,
    requestId,
    browserSessionId: browser.id,
  })
  if (!consent)
    return pageResponse(JSON.stringify({ error: 'invalid_request' }), 400, browser.cookie, { 'Content-Type': 'application/json; charset=utf-8' })

  if (!input.identity) {
    const authorization = new URL(input.provider.endpoints.authorization)
    const resume = `${authorization.pathname}?request_id=${encodeURIComponent(requestId)}`
    return pageResponse(null, 302, browser.cookie, {
      Location: `/login?redirect=${encodeURIComponent(resume)}`,
    })
  }

  if (!input.identity.label.trim() || !input.csrfToken)
    return pageResponse(JSON.stringify({ error: 'server_error' }), 500, browser.cookie, { 'Content-Type': 'application/json; charset=utf-8' })

  const html = await input.dependencies.render(input.provider.consent.view, {
    consent,
    signedInIdentity: input.identity.label,
    selectedWorkspace: input.identity.workspaceLabel ?? null,
    consentAction: input.provider.endpoints.authorization,
    csrfToken: input.csrfToken,
  })
  return pageResponse(html, 200, browser.cookie, { 'Content-Type': 'text/html; charset=utf-8' })
}

/** Validate and persist one browser authorization request behind an opaque handle. */
export async function beginOAuthAuthorizationRequest(
  input: BeginOAuthAuthorizationRequestInput,
): Promise<BegunOAuthAuthorizationRequest> {
  const parsed = parseOAuthAuthorizationRequest(input.query)
  const client = await loadOAuthAuthorizationClient(parsed.clientId)
  if (!client)
    throw new OAuthAuthorizationRequestError('invalid_request', 'OAuth authorization request is invalid.')

  const request = validateOAuthAuthorizationRequest(input.provider, client, parsed)
  const requestId = await createOAuthAuthorizationRequestSession(
    request,
    input.browserSessionId,
    input.provider.lifetimes.authorizationRequest,
  )
  return { requestId }
}

/**
 * Complete one authenticated, CSRF-verified consent form submission.
 *
 * Identity and workspace values are server-derived inputs. The browser body
 * contributes only the opaque request handle and approve or deny decision.
 */
export async function handleOAuthAuthorizationConsentRequest(
  input: HandleOAuthAuthorizationConsentRequestInput,
): Promise<Response> {
  if (input.request.method !== 'POST')
    return localAuthorizationError(405)
  if (input.request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded')
    return localAuthorizationError(415)

  const contentLength = Number(input.request.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > 4096)
    return localAuthorizationError(400)

  let consent

  try {
    consent = parseOAuthAuthorizationConsentRequest(await readTextBody(input.request, 4096))
  }
  catch (error) {
    if (error instanceof OAuthAuthorizationConsentRequestError)
      return localAuthorizationError(400)
    if (error instanceof RequestBodyError) return localAuthorizationError(error.status)

    throw error
  }

  const json = input.request.headers.get('accept')?.split(',').some(value => value.trim().split(';')[0] === 'application/json') === true
  const browserSessionId = oauthAuthorizationBrowserSession(input.request, input.provider).id

  if (consent.decision === 'deny') {
    const denied = await denyOAuthAuthorizationRequestSession(consent.requestId, browserSessionId)
    return denied.ok ? oauthAuthorizationConsentResponse(denied.value, input.provider.issuer, { json }) : localAuthorizationError(400)
  }

  let approved

  try {
    approved = await approveOAuthAuthorizationRequestSession({
      provider: input.provider,
      requestId: consent.requestId,
      browserSessionId,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      workspaceId: input.workspaceId,
      resolveWorkspaceId: input.resolveWorkspaceId,
      authorizationCodeLifetimeMs: input.provider.lifetimes.authorizationCode,
      approvedScopes: consent.approvedScopes,
    })
  }
  catch (error) {
    if (error instanceof OAuthAuthorizationRequestError)
      return oauthAuthorizationRequestErrorResponse(error, input.provider.issuer) ?? localAuthorizationError(400)

    throw error
  }

  return approved.ok ? oauthAuthorizationConsentResponse(approved.value, input.provider.issuer, { json }) : localAuthorizationError(400)
}
