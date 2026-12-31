import { report } from '@stacksjs/logging'
import { Auth } from './authentication'
import { authCookieName } from './cookie-auth'
import { MFA_ENROLLMENT_PATH, mfaEnrollmentPending } from './mfa'
import { PASSWORD_CHANGE_PATH, passwordChangePending } from './password-change'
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
   * Where `auth` sends a signed-in visitor who must choose a new password,
   * with `?next=` added. Defaults to `/password/change`, the one page such a
   * visitor may see. It comes before `enrollTo` when both are due.
   */
  changePasswordAt?: string
  /**
   * Resolves a token to its user, or to undefined for anything invalid.
   * Throw only when the token could not be checked: `auth` then answers 503
   * rather than sending a visitor who may be signed in to sign in again.
   * Defaults to `Auth.getUserFromToken` — the same check a bearer gets.
   */
  validate?: (token: string) => Promise<unknown>
}

/** What `signedInUser` answers when it could not find out. */
const UNCHECKED = Symbol('sign-in unchecked')

const UNCHECKED_PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Try again</title></head><body><p>We could not check your sign-in just now. Reload the page to try again.</p></body></html>'

/**
 * What a page gate answers when the token or session lookup itself failed: a
 * locked SQLite file, a database that is restarting. Not the sign-in page.
 * The visitor may well be signed in, and sending them there signed a valid
 * session out while the page's own header still showed them signed in. A 503
 * asks for a reload, which usually finds the database back. The stx page gate
 * and the production dashboard both answer with it.
 */
export function uncheckedSignInResponse(): Response {
  return new Response(UNCHECKED_PAGE, {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store, private',
      'Retry-After': '5',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    },
  })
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
  const changePasswordAt = options.changePasswordAt ?? PASSWORD_CHANGE_PATH
  const validate = options.validate ?? (token => Auth.getUserFromToken(token))

  /** A lookup that failed: reported with stack/context, and answered as neither signed in nor signed out. */
  function unchecked(error: unknown): typeof UNCHECKED {
    report(error, { label: '[auth] Page gate could not check sign-in', status: 503 })
    return UNCHECKED
  }

  /**
   * The visitor's user, undefined for nobody, or `UNCHECKED` when the lookup
   * itself failed. Only a lookup that answered can say "nobody": a failure
   * says nothing about the visitor.
   */
  async function signedInUser(ctx: StxPageContext): Promise<unknown> {
    const token = ctx.cookies[authCookieName({ name: options.cookieName })]

    if (token) {
      try {
        return await validate(token)
      }
      catch (error) {
        // Never a fall through to a different credential (session_id): the
        // token is the one the visitor presented.
        return unchecked(error)
      }
    }

    // Also recognize database-backed browser sessions started via startBrowserSession().
    const sessionId = ctx.cookies.session_id

    if (sessionId && !options.validate) {
      try {
        const { sessionUser } = await import('./session-auth')
        return await sessionUser(sessionId)
      }
      catch (error) {
        return unchecked(error)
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
    let ended: string | null = null

    if (token && !options.validate) {
      try {
        ended = await sessionEndOf(token)
      }
      catch (error) {
        // Best-effort reason tag: a lookup failure must not block the login redirect.
        unchecked(error)
      }
    }

    return ended ? `${redirectTo}${redirectTo.includes('?') ? '&' : '?'}signed_out=${ended}` : redirectTo
  }

  /** Whether the request is for this page itself, with or without a trailing slash. */
  function isPage(req: Request, page: string): boolean {
    try {
      const pathname = new URL(req.url).pathname
      return (pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname) === page
    }
    catch {
      return false
    }
  }

  const auth = Object.assign(async (req: Request, ctx: StxPageContext) => {
      const user = await signedInUser(ctx)
      if (user === UNCHECKED)
        return uncheckedSignInResponse()

      if (user) {
        // Signed in, but required to choose a new password, or to have a
        // second factor it does not have: that page is the only one it may
        // see until it did. Only the default validation knows the account
        // behind the token.
        if (!options.validate) {
          try {
            if (await passwordChangePending(user as { id: unknown })) {
              if (!isPage(req, changePasswordAt))
                return ctx.redirect(changePasswordAt)
            }
            else if (!isPage(req, enrollTo) && await mfaEnrollmentPending(user as { id: unknown })) {
              return ctx.redirect(enrollTo)
            }
          }
          catch (error) {
            unchecked(error)
            return uncheckedSignInResponse()
          }
        }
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
      // A lookup that failed shows the page: it is public, and shown to
      // anyone signed out.
      const user = await signedInUser(ctx)
      if (user && user !== UNCHECKED)
        return new Response(null, { status: 302, headers: { Location: home } })

      return null
  }, { priority: 1 })

  return { auth, guest }
}
