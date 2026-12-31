/**
 * Where a sign-in was asked to return to, carried through every way of
 * signing in.
 *
 * A page that needs somebody signed in sends them to `/login?next=...` (the
 * page gate) or `/login?redirect=...` (a link written by hand). The password
 * form honoured that. Three other ways on from the sign-in page did not, and
 * each one ended somewhere the visitor had not asked for:
 *
 * - the social sign-in buttons, which leave the site and come back through a
 *   callback that only knows a return it was handed as `redirect_to`;
 * - "Sign up", for somebody who turns out not to have an account yet;
 * - "Sign in" on the register page, for somebody who does.
 *
 * `buddy hq:connect` is where it showed: an approve link opened signed out,
 * "Continue with GitHub", and the visitor was on a dashboard while their
 * terminal waited for a confirmation nobody was asked for.
 *
 * The destination comes from the address bar, which anyone can write, so it is
 * never followed as given: only a path on this site survives, and an absolute
 * or protocol-relative URL answers nothing.
 *
 * Kept free of imports so a view's server script and a component's client
 * script can both use it.
 */

/** A path on this site, normalized, or nothing. `/` counts as nothing. */
export function safeAuthReturn(value: unknown): string {
  if (typeof value !== 'string')
    return ''

  const candidate = value.trim()
  if (candidate.length === 0 || candidate.length > 2048)
    return ''
  // Browsers fold backslashes and control characters while parsing, so
  // `/\evil.example` is an absolute URL to them.
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001F\u007F]/.test(candidate))
    return ''
  if (!candidate.startsWith('/') || candidate.startsWith('//'))
    return ''

  try {
    const base = new URL('https://stacks.invalid')
    const resolved = new URL(candidate, base)
    if (resolved.origin !== base.origin)
      return ''

    const target = `${resolved.pathname}${resolved.search}${resolved.hash}`
    return target.startsWith('/') && !target.startsWith('//') && target !== '/' ? target : ''
  }
  catch {
    return ''
  }
}

type QueryRecord = Record<string, unknown>

function queryValue(search: unknown, name: string): unknown {
  if (typeof search === 'string')
    return new URLSearchParams(search).get(name)
  if (search instanceof URLSearchParams)
    return search.get(name)

  if (search && typeof search === 'object') {
    const value = (search as QueryRecord)[name]
    // A repeated parameter arrives as a list; only its first value counts.
    return Array.isArray(value) ? value[0] : value
  }

  return undefined
}

/**
 * The destination this page was asked to return to, or nothing.
 *
 * `search` is the query as whoever has it holds it: the raw string a server
 * script is given, a `URLSearchParams`, or the router's object. `redirect`
 * wins over `next`, the order the sign-in form itself reads them in.
 */
export function requestedAuthReturn(search: unknown): string {
  return safeAuthReturn(queryValue(search, 'redirect') ?? queryValue(search, 'next'))
}

/** `href` with the destination attached, or `href` unchanged when there is none. */
export function withAuthReturn(href: string, destination: unknown, param: string = 'redirect'): string {
  const target = safeAuthReturn(destination)
  if (!target)
    return href

  return `${href}${href.includes('?') ? '&' : '?'}${param}=${encodeURIComponent(target)}`
}

/**
 * The link that starts a social sign-in and returns to the destination.
 *
 * `SocialRedirectAction` reads `redirect_to`, and the callback hands the
 * finished sign-in to `/login?redirect=...`, where a two-factor code is asked
 * for when the account has one before the visitor is sent on.
 */
export function socialSignInHref(provider: string, destination: unknown): string {
  return withAuthReturn(`/auth/${encodeURIComponent(provider)}`, destination, 'redirect_to')
}
