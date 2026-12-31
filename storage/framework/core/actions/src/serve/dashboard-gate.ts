/**
 * Who may see a dashboard page in production.
 *
 * The dev dashboard runs with `auth: false` on purpose - it serves one
 * developer on localhost. Deploying that same server unchanged publishes every
 * staff page to the internet, so this is the piece that has to exist before a
 * dashboard can be exposed at all.
 *
 * DENY BY DEFAULT is the whole design. stx's page middleware
 * (`definePageMeta({ middleware: ['auth'] })`) is opt-in per page, which means
 * a page that forgets the declaration is public - and in the app this was
 * built for, ZERO of eleven dashboard pages declared it. An allowlist of the
 * few pages that must render signed-out is the only shape where forgetting
 * something fails closed.
 *
 * The decision is pure and lives here alone so it can be tested without a
 * server, a database or a browser. `serve/dashboard.ts` only supplies the
 * request and a token validator.
 */

/** What the gate decided, and why. */
export type GateDecision =
  /** Render it: no session needed for this path. */
  | { allow: true, reason: 'public-page' | 'asset' | 'delegated' }
  /** Render it: a valid session was presented. */
  | { allow: true, reason: 'authenticated' }
  /** Send them to sign in or refuse with 403 when lacking staff role. */
  | { allow: false, reason: 'no-session' | 'invalid-session' | 'forbidden' }
  /**
   * The token or role lookup itself failed, a database that is locked or
   * restarting. Refused, but not an invalid session: the visitor may well be
   * signed in, so the server answers 503 instead of the sign-in page.
   */
  | { allow: false, reason: 'unchecked', error: unknown }
  /** The production dashboard does not accept public registration. */
  | { allow: false, reason: 'registration-disabled' }
  /** Send them to set up the second factor they must have and do not (stacksjs/stacks#3601). */
  | { allow: false, reason: 'mfa-enrollment' }
  /** Send them to choose a new password (`requirePasswordChange()`). */
  | { allow: false, reason: 'password-change' }

export interface GateOptions {
  /** Page paths that must render for a signed-out visitor. */
  publicPaths?: readonly string[]
  /** Make the registration page and its form submission public. Defaults to false. */
  selfRegistration?: boolean
  /** Optional role/ability check run after `validate` resolves a signed-in user. */
  authorize?: (user: unknown) => Promise<boolean> | boolean
  /**
   * Whether a signed-in user must enroll a second factor before seeing any
   * page but `enrollPath` (stacksjs/stacks#3601). Asked after `authorize`. It
   * throwing is not an invalid session: a requirement that cannot be read
   * fails the request rather than sending the user to sign in again.
   */
  enrollmentPending?: (user: unknown) => Promise<boolean> | boolean
  /** The one page a user who must enroll may see. Defaults to `/two-factor/setup`. */
  enrollPath?: string
  /**
   * Whether a signed-in user must choose a new password before seeing any
   * page but `changePasswordPath`. Asked before `enrollmentPending`: when both
   * are due the password comes first.
   */
  passwordChangePending?: (user: unknown) => Promise<boolean> | boolean
  /** The one page a user who must change their password may see. Defaults to `/password/change`. */
  changePasswordPath?: string
}

/**
 * Paths that must work before anyone can possibly be signed in.
 *
 * Sign-in, password recovery, and liveness are available before sign-in.
 */
const DEFAULT_PUBLIC_PATHS = ['/login', '/health', '/forgot-password', '/setup'] as const
// The default mail link's token occupies one path segment.
const RESET_PASSWORD_PAGE = /^\/password\/reset\/[A-Za-z0-9_-]+$/

/**
 * Static asset extensions that may render without a session so the sign-in
 * page has its stylesheets, scripts, fonts and images.
 *
 * Intentionally excludes page/template extensions (`.stx`, `.html`, `.htm`,
 * `.md`) and arbitrary dotted identifiers (such as `/users/jane.doe` or
 * `/releases/v1.2`), which must always pass through the auth gate.
 */
const PUBLIC_ASSET_EXTENSIONS = new Set([
  '.css',
  '.js',
  '.mjs',
  '.map',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.ico',
  '.webmanifest',
])

function hasPathTraversal(pathname: string): boolean {
  if (pathname.includes('\0') || pathname.includes('\\'))
    return true

  let decoded = pathname

  for (let i = 0; i < 2; i++) {
    if (decoded.includes('\0') || decoded.includes('\\'))
      return true
    if (decoded.split('/').some(seg => seg === '..'))
      return true

    try {
      const next = decodeURIComponent(decoded)
      if (next === decoded)
        break

      decoded = next
    }
    catch {
      return true
    }
  }

  return decoded.includes('\0') || decoded.includes('\\') || decoded.split('/').some(seg => seg === '..')
}

/**
 * A request for a file rather than a page.
 *
 * Assets are allowed through unauthenticated because the sign-in page needs
 * its stylesheet and scripts to render at all, and because a static asset
 * filename is not the data being protected. Only known static asset extensions
 * or the runtime's own internal asset prefixes pass; dotted route parameters
 * like `/users/jane.doe` or `/messages/report.stx` fall through to the gate.
 */
export function isAssetPath(pathname: string): boolean {
  if (hasPathTraversal(pathname))
    return false

  if (pathname.startsWith('/_stx/') || pathname.startsWith('/@'))
    return true

  const last = pathname.slice(pathname.lastIndexOf('/') + 1)
  const dot = last.lastIndexOf('.')
  if (dot <= 0 || dot === last.length - 1)
    return false

  return PUBLIC_ASSET_EXTENSIONS.has(last.slice(dot).toLowerCase())
}

/**
 * Whether this request even reaches the page layer.
 *
 * API paths and mutations belong to the router after dashboard-specific
 * checks. The router authenticates on its own terms: a POST to `/login` has to arrive
 * unauthenticated, by definition. Gating those here would either break sign-in
 * or double-gate an endpoint that already returns 401.
 */
/**
 * Framework auth/health JSON endpoints mounted at root by `defaults/routes/auth.ts`
 * and proxied by `isApiBoundRequest()` (`FRAMEWORK_API_PATHS`). Delegating them
 * ensures Bearer-authenticated API callers receive JSON responses instead of a
 * 302 redirect to `/login`.
 */
const DELEGATED_FRAMEWORK_API_EXACT_PATHS = new Set([
  '/up',
  '/me',
  '/me/data-export',
  '/two-factor',
  '/auth/passkeys',
  '/auth/tokens',
  '/auth/abilities',
  '/auth/oauth/clients',
  '/auth/oauth/connections',
])

export function isDelegatedRequest(method: string, pathname: string): boolean {
  if (pathname === '/api' || pathname.startsWith('/api/'))
    return true

  if (DELEGATED_FRAMEWORK_API_EXACT_PATHS.has(pathname) || pathname.startsWith('/auth/oauth/') || pathname.startsWith('/payments/'))
    return true

  return method !== 'GET' && method !== 'HEAD'
}

/**
 * Decide whether a dashboard request may be rendered.
 *
 * `validate` resolves a token to its user, or to anything falsy for a token
 * that is forged, expired or revoked - the same check a bearer token gets. It
 * throwing, or `authorize` throwing, means the lookup itself failed: the
 * request is refused as `unchecked`, never admitted.
 */
export async function decideDashboardAccess(
  request: { method: string, pathname: string, token: string | undefined },
  validate: (token: string) => Promise<unknown>,
  options: GateOptions = {},
): Promise<GateDecision> {
  const publicPaths = options.publicPaths ?? DEFAULT_PUBLIC_PATHS

  if (hasPathTraversal(request.pathname))
    return { allow: false, reason: 'invalid-session' }

  // Compare the page path after removing trailing slashes, just as the view
  // router does. The registration form is subject to the same policy.
  const pathname = request.pathname.length > 1 ? request.pathname.replace(/\/+$/, '') : request.pathname
  const isRegistration = pathname === '/register'

  if (isRegistration && request.method === 'POST' && options.selfRegistration !== true)
    return { allow: false, reason: 'registration-disabled' }

  if (isDelegatedRequest(request.method, request.pathname))
    return { allow: true, reason: 'delegated' }

  if (isAssetPath(request.pathname))
    return { allow: true, reason: 'asset' }

  const isDefaultResetPage = !options.publicPaths && RESET_PASSWORD_PAGE.test(pathname)
  const isPublicRegistrationPage = isRegistration && options.selfRegistration === true
  if (publicPaths.includes(pathname) || isDefaultResetPage || isPublicRegistrationPage)
    return { allow: true, reason: 'public-page' }

  if (!request.token)
    return { allow: false, reason: 'no-session' }

  let user: unknown

  try {
    user = await validate(request.token)

    if (user && options.authorize) {
      const authorized = await options.authorize(user)
      if (!authorized)
        return { allow: false, reason: 'forbidden' }
    }
  }
  catch (error) {
    // Never a pass: a crash is not an access grant. Nor an invalid session:
    // a lookup that failed found nothing out about the visitor.
    return { allow: false, reason: 'unchecked', error }
  }

  if (!user)
    return { allow: false, reason: 'invalid-session' }

  // Signed in with a password they have to replace: the change page is the one
  // page they may see until they did.
  if (options.passwordChangePending && await options.passwordChangePending(user)) {
    return pathname === (options.changePasswordPath ?? '/password/change')
      ? { allow: true, reason: 'authenticated' }
      : { allow: false, reason: 'password-change' }
  }

  // Signed in, and required to have a second factor it does not have: the
  // enrollment page is the one page it may see until it has one.
  if (options.enrollmentPending && pathname !== (options.enrollPath ?? '/two-factor/setup') && await options.enrollmentPending(user))
    return { allow: false, reason: 'mfa-enrollment' }

  return { allow: true, reason: 'authenticated' }
}
