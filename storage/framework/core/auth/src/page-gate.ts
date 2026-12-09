import { Auth } from './authentication'
import { authCookieName } from './cookie-auth'
import { MFA_ENROLLMENT_PATH, mfaEnrollmentPending } from './mfa'
import { sessionEndOf } from './tokens'

/**
 * The stx page gate, with the token actually validated.
 *
 * bun-plugin-stx's built-in `auth` / `guest` middleware — the pair behind
 * `definePageMeta({ middleware: ['auth'] })` — checks only that the auth
 * cookie EXISTS. `document.cookie = 'auth-token=x'` in a console satisfied it
 * on every protected page, and a stale cookie trapped a signed-out visitor on
 * `guest` pages (stacksjs/stacks#2274).
 *
 * stx-serve builds its registry as `{ ...builtInMiddleware, ...options.middleware }`,
 * so entries supplied here win over the built-ins by construction. These
 * validate the cookie's token exactly as a bearer token would be — through
 * `Auth.getUserFromToken()`, so a forged, revoked or expired token redirects
 * the same as no token at all.
 *
 * This gates SSR page rendering; API requests validate their own credentials.
 * Both the dev views server and `buddy serve` register it.
 */

interface StxPageContext {
  cookies: Record<string, string>
  /** stx-serve's redirect helper; it appends `?next=<original path>`. */
  redirect: (to: string, status?: number) => Response
}

export interface PageGateOptions {
  /** Cookie carrying the session token. Defaults to {@link authCookieName}. */
  cookieName?: string
  /**
   * Where `auth` sends an unauthenticated visitor. Defaults to `/login`. A
   * visitor automatic logoff signed out arrives with `signed_out=idle` or
   * `signed_out=lifetime` added, so the page can say why.
   */
  redirectTo?: string
  /** Where `guest` sends a signed-in visitor. Defaults to `/`. */
  home?: string
  /**
   * Where `auth` sends a signed-in visitor who must enroll a second factor
   * and has not (stacksjs/stacks#3601), with `?next=` added. Defaults to
   * `/two-factor/setup`, the one page such a visitor may see.
   */
  enrollTo?: string
  /**
   * Resolves a token to its user, or to undefined for anything invalid.
   * Defaults to `Auth.getUserFromToken` — the same check a bearer gets.
   */
  validate?: (token: string) => Promise<unknown>
}

// eslint-disable-next-line pickier/no-unused-vars
type StxPageMiddleware = ((request: Request, context: StxPageContext) => Promise<Response | null>) & {
  priority: number
}

/**
 * The `middleware` map to pass to stx-serve, overriding its existence-only
 * built-ins with token-validating equivalents.
 */
export function stxPageAuthMiddleware(options: PageGateOptions = {}): Record<'auth' | 'guest', StxPageMiddleware> {
  const redirectTo = options.redirectTo ?? '/login'
  const home = options.home ?? '/'
  const enrollTo = options.enrollTo ?? MFA_ENROLLMENT_PATH
  const validate = options.validate ?? (token => Auth.getUserFromToken(token))

  async function signedInUser(ctx: StxPageContext): Promise<unknown> {
    const token = ctx.cookies[authCookieName({ name: options.cookieName })]
    if (token) {
      try {
        return await validate(token)
      }
      catch {
        // A malformed or invalid explicit auth token must fail closed and
        // never silently fall through to a different credential (session_id).
        return undefined
      }
    }

    // Also recognize database-backed browser sessions started via startBrowserSession().
    const sessionId = ctx.cookies.session_id
    if (sessionId && !options.validate) {
      try {
        const { sessionUser } = await import('./session-auth')
        return await sessionUser(sessionId)
      }
      catch {
        return undefined
      }
    }

    return undefined
  }

  /**
   * The sign-in page, saying why when automatic logoff ended the session the
   * cookie's token belonged to (stacksjs/stacks#3602). Only for the default
   * validation: a custom one has tokens of its own.
   */
  async function signInPage(ctx: StxPageContext): Promise<string> {
    const token = ctx.cookies[authCookieName({ name: options.cookieName })]
    const ended = token && !options.validate ? await sessionEndOf(token) : null
    return ended ? `${redirectTo}${redirectTo.includes('?') ? '&' : '?'}signed_out=${ended}` : redirectTo
  }

  /** Whether the request is for the enrollment page itself, with or without a trailing slash. */
  function isEnrollmentPage(req: Request): boolean {
    try {
      const pathname = new URL(req.url).pathname
      return (pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname) === enrollTo
    }
    catch {
      return false
    }
  }

  const auth = Object.assign(async (req: Request, ctx: StxPageContext) => {
      const user = await signedInUser(ctx)
      if (user) {
        // Signed in, but required to have a second factor it does not have:
        // enrollment is the only page it may see until it has one. Only the
        // default validation knows the account behind the token.
        if (!options.validate && !isEnrollmentPage(req) && await mfaEnrollmentPending(user as { id: unknown }))
          return ctx.redirect(enrollTo)
        // Stamped as the route `Auth` middleware stamps it. This gate replaces
        // that middleware on pages, and what runs after it reads the user from
        // the request: `can:ability` (`authenticatedUser()`), `request.user()`
        // and `request.can()`. Without it a page behind
        // `['auth', 'can:access-admin']` refused every signed-in user, the
        // gate seeing nobody.
        if (req && typeof req === 'object')
          (req as Request & { _authenticatedUser?: unknown })._authenticatedUser = user
        return null
      }

      return ctx.redirect(await signInPage(ctx))
  }, { priority: 1 })

  const guest = Object.assign(async (_req: Request, ctx: StxPageContext) => {
      // Only a VALID session bounces a visitor off a guest page — a stale
      // or forged cookie no longer locks a signed-out browser out of /login.
      if (await signedInUser(ctx))
        return new Response(null, { status: 302, headers: { Location: home } })

      return null
  }, { priority: 1 })

  return { auth, guest }
}
