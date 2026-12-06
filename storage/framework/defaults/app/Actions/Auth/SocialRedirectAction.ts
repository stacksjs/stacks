import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { Action } from '@stacksjs/actions/runtime'
import { optionalRequestUser } from '@stacksjs/auth'
import { response } from '@stacksjs/router'
import { isSocialProviderConfigured, issueOAuthFlow, SOCIAL_PROVIDERS, socialProvider } from '@stacksjs/socials'
import { safeHandoffChallenge, safeSocialReturnPath, SOCIAL_FLOW_TTL_MS, socialFlowCookieOptions, socialFlowPurpose } from './social-flow'

/**
 * `GET /auth/{provider}` — send the browser to the provider's consent page
 * (stacksjs/stacks#2276).
 *
 * A provider that is not fully configured 404s rather than redirecting into a
 * half-built OAuth flow: the sign-in page renders its buttons from
 * `configuredSocialProviders()`, so a visitor only reaches this with a name
 * that works — anything else is URL guessing.
 *
 * The `state` in the provider URL comes from `issueOAuthFlow()`: single use,
 * ten minutes, and bound to this browser by an HttpOnly cookie, so the
 * callback can refuse a code that this browser did not ask for (login CSRF).
 * Apple's flow also carries a nonce the callback finds in the id_token, and
 * X's carries its PKCE verifier.
 *
 * `?redirect_to=/path` picks where the browser lands afterwards. Only a
 * same-origin relative path is kept; anything else lands on `/`.
 *
 * `?intent=link` connects the provider account to the signed-in user instead
 * of signing in (account settings). The route is public, so the signed-in
 * user is read from the session cookie the navigation carries; the flow records
 * who asked, and the callback links only for that same signed-in user.
 */
export default new Action({
  name: 'SocialRedirectAction',
  description: 'Redirects the browser to a social provider\'s OAuth consent page.',
  method: 'GET',

  async handle(request: RequestInstance) {
    const provider = String(request.getParam('provider') ?? '').toLowerCase()

    if (!isSocialProviderConfigured(provider))
      return response.notFound(`Social provider "${provider}" is not configured.`)

    const driver = socialProvider(provider)
    if (!driver)
      return response.notFound(`Social provider "${provider}" is not configured.`)

    const descriptor = SOCIAL_PROVIDERS[provider as keyof typeof SOCIAL_PROVIDERS]
    const verifier = descriptor.pkce ? Buffer.from(randomBytes(32)).toString('base64url') : undefined
    const redirectTo = safeSocialReturnPath(request.get('redirect_to'))
    const rawHandoffChallenge = request.get('handoff_challenge')
    const handoffChallenge = safeHandoffChallenge(rawHandoffChallenge)
    if (rawHandoffChallenge !== undefined && rawHandoffChallenge !== null && rawHandoffChallenge !== '' && !handoffChallenge)
      return response.badRequest('Invalid handoff_challenge: expected 64 lowercase hex characters (SHA-256).')
    let linkUserId: number | undefined
    if (request.get('intent') === 'link') {
      // Started from this app's settings page, never from another site: a
      // cross-site page must not be able to start a connect for the visitor.
      if (request.headers.get('sec-fetch-site') === 'cross-site')
        return response.forbidden('Connect accounts from your account settings.')
      const user = await optionalRequestUser(request)
      if (!user?.id)
        return response.unauthorized('Sign in to connect an account.')
      linkUserId = Number(user.id)
    }

    const flow = await issueOAuthFlow({
      purpose: socialFlowPurpose(provider),
      ttlMs: SOCIAL_FLOW_TTL_MS,
      nonce: descriptor.nonce,
      data: {
        ...(redirectTo && { redirectTo }),
        ...(verifier && { verifier }),
        ...(linkUserId !== undefined && { linkUserId }),
        ...(handoffChallenge && { handoffChallenge }),
      },
      cookie: socialFlowCookieOptions(descriptor.postCallback),
    })

    driver.withState(flow.state)
    if (verifier)
      driver.withCodeVerifier(verifier)
    if (flow.nonce)
      driver.with({ nonce: flow.nonce })

    const headers = new Headers({
      'Location': await driver.getAuthUrl(),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    })
    if (flow.cookie)
      headers.append('Set-Cookie', flow.cookie)

    return new Response(null, { status: 302, headers })
  },
})
