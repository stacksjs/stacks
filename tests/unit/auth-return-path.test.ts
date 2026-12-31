import { describe, expect, it } from 'bun:test'
import { resolve } from 'node:path'
import { requestedAuthReturn, safeAuthReturn, socialSignInHref, withAuthReturn } from '../../storage/framework/defaults/functions/auth-return'

/**
 * Every way on from the sign-in page keeps where it was asked to return to.
 *
 * The password form did. The social buttons, "Sign up" and the register
 * page's "Sign in" did not, so a visitor sent to sign in from a page that
 * needed them (the `buddy hq:connect` approve page is the one that showed it)
 * ended on the default landing page instead.
 */

const APPROVE = '/cli/connect?code=T-7-D_wNoBcWEsXJYgHokh4DB4GtngYPGzdFVM11amk'
const defaults = (path: string): Promise<string> => Bun.file(resolve('storage/framework/defaults', path)).text()

describe('the return a sign-in page was asked for', () => {
  it('is read from the query however it is held, redirect before next', () => {
    expect(requestedAuthReturn(`?next=${encodeURIComponent(APPROVE)}`)).toBe(APPROVE)
    expect(requestedAuthReturn(`redirect=${encodeURIComponent('/billing')}&next=${encodeURIComponent(APPROVE)}`)).toBe('/billing')
    expect(requestedAuthReturn(new URLSearchParams({ next: APPROVE }))).toBe(APPROVE)
    expect(requestedAuthReturn({ next: APPROVE })).toBe(APPROVE)
    expect(requestedAuthReturn({ next: [APPROVE, '/other'] })).toBe(APPROVE)
  })

  it('is nothing when none was asked for', () => {
    for (const search of ['', '?error=sso_denied', undefined, null, {}, new URLSearchParams(), { next: '/' }])
      expect(requestedAuthReturn(search)).toBe('')
  })

  it('is nothing for anything that is not a path on this site', () => {
    for (const value of ['https://evil.test/', '//evil.test', '/\\evil.test', 'javascript:alert(1)', 'dashboard', '/a\nb', ' ', 42, `/${'a'.repeat(2048)}`])
      expect(safeAuthReturn(value)).toBe('')
    expect(requestedAuthReturn('?next=https%3A%2F%2Fevil.test%2F')).toBe('')
    expect(requestedAuthReturn('?redirect=%2F%2Fevil.test')).toBe('')
  })

  it('travels on a link, and a link with none is left alone', () => {
    expect(withAuthReturn('/register', APPROVE)).toBe(`/register?redirect=${encodeURIComponent(APPROVE)}`)
    expect(withAuthReturn('/login?signed_out=idle', '/billing')).toBe('/login?signed_out=idle&redirect=%2Fbilling')
    expect(withAuthReturn('/register', '')).toBe('/register')
    expect(withAuthReturn('/register', 'https://evil.test/')).toBe('/register')
  })

  it('reaches the social redirect as redirect_to, and survives the round trip', () => {
    const href = socialSignInHref('github', APPROVE)
    expect(href).toBe(`/auth/github?redirect_to=${encodeURIComponent(APPROVE)}`)
    expect(new URL(href, 'https://app.test').searchParams.get('redirect_to')).toBe(APPROVE)
    expect(socialSignInHref('google', '')).toBe('/auth/google')
    expect(socialSignInHref('google', '//evil.test')).toBe('/auth/google')
  })
})

describe('the default sign-in and register pages', () => {
  it('hand the return to every social button', async () => {
    for (const view of ['resources/views/login.stx', 'resources/views/register.stx']) {
      const source = await defaults(view)
      expect(source).toContain('import { requestedAuthReturn, socialSignInHref } from \'../../functions/auth-return\'')
      expect(source).toContain('href: socialSignInHref(provider.name, authReturn),')
      // No button is left that would forget where the visitor was going.
      expect(source).not.toContain('href: `/auth/${provider.name}`')
    }
  })

  it('hand it to each other', async () => {
    const login = await defaults('resources/components/Dashboard/Auth/Login.stx')
    expect(login).toContain('withAuthReturn(localizeAuthHref(\'/register\', ssrLocalePrefix), requestedAuthReturn(useRoute().query))')
    expect(login).toMatch(/href="\{\{ ssrRegisterHref \}\}"\s+:href="signUpHref\(\)"/)

    const register = await defaults('resources/components/Dashboard/Auth/Register.stx')
    expect(register).toContain('withAuthReturn(localizeAuthHref(\'/login\', ssrLocalePrefix), requestedAuthReturn(useRoute().query))')
    expect(register).toMatch(/href="\{\{ ssrLoginHref \}\}"\s+:href="signInHref\(\)"/)
  })

  it('agree with the social callback about what a return may be', async () => {
    const { safeSocialReturnPath, handoffLanding } = await import('../../storage/framework/defaults/app/Actions/Auth/social-flow')
    expect(safeSocialReturnPath(APPROVE)).toBe(APPROVE)
    // The callback lands on the sign-in page, which finishes the hand-off
    // (asking for a two-factor code when the account has one) and goes on.
    expect(requestedAuthReturn(new URL(handoffLanding(APPROVE), 'https://app.test').search)).toBe(APPROVE)
  })
})
