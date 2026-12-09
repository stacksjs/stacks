/**
 * Where a social sign-in lands in the browser. The callback puts a one-use
 * code in the fragment on `/login?redirect=<destination>`
 * (fixtures/social-callback-flow.ts covers that end to end); these check that
 * the default login page and `useAuth()` actually redeem it. Both live in
 * `defaults/` and are userland-copied, so, like two-factor-login-wiring, this
 * is a source check rather than a browser run.
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const DEFAULTS_ROOT = resolve(__dirname, '../../../defaults')
const read = (path: string) => readFileSync(resolve(DEFAULTS_ROOT, path), 'utf-8')

describe('social sign-in landing', () => {
  test('web hand-offs go through the login page; custom-scheme returns are left alone', async () => {
    const { handoffLanding } = await import('../../../defaults/app/Actions/Auth/social-flow')
    expect(handoffLanding('/')).toBe('/login')
    expect(handoffLanding('/account?tab=1')).toBe('/login?redirect=%2Faccount%3Ftab%3D1')
    expect(handoffLanding('myapp://signed-in')).toBe('myapp://signed-in')
  })

  test('useAuth().completeSocialLogin strips the code from history, then redeems it at /auth/handoff', () => {
    const source = read('functions/auth.ts')
    expect(source).toMatch(/completeSocialLogin: \(\) => Promise</)
    const body = source.slice(source.indexOf('async function completeSocialLogin'), source.indexOf('async function logout'))
    expect(body).toMatch(/readSessionHandoffCode\(window\.location\.hash\)/)
    // replaceState comes before the request: Back must never return to the code.
    expect(body.indexOf('history.replaceState')).toBeGreaterThan(-1)
    expect(body.indexOf('history.replaceState')).toBeLessThan(body.indexOf('/auth/handoff'))
    expect(body).toMatch(/stripSessionHandoff\(window\.location\.hash\)/)
    expect(body).toMatch(/isTwoFactorChallenge\(data\)/)
    expect(body).toMatch(/storeLogin\(data\)/)
    expect(source).toMatch(/\n {4}completeSocialLogin,\n/)
  })

  test('LoginDashboard redeems on load, continues a 2FA challenge, and shows ?social_error=', () => {
    const source = read('resources/components/Dashboard/Auth/LoginDashboard.stx')
    expect(source).toMatch(/const \{ completeSocialLogin, login, loginWithPasskey, verifyTwoFactorLogin \} = useAuth\(\)/)
    expect(source).toMatch(/onMount\(\(\) => \{\s*void redeemSocialSignIn\(\)/)
    const body = source.slice(source.indexOf('async function redeemSocialSignIn'), source.indexOf('onMount('))
    expect(body).toMatch(/route\.query\.social_error/)
    expect(body).toMatch(/await completeSocialLogin\(\)/)
    expect(body).toMatch(/challengeToken\.set\(result\.challenge_token\)/)
    // Through afterSignIn: an account that must set up a second factor goes there first (stacksjs/stacks#3601).
    expect(body).toMatch(/navigate\(afterSignIn\(result, safeRedirect\(\)\), \{ replace: true, reload: true \}\)/)
  })
})
