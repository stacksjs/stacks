import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterSignIn, MFA_ENROLLMENT_PAGE, PASSWORD_CHANGE_PAGE } from '../../storage/framework/defaults/functions/auth'

// Required MFA in the browser (stacksjs/stacks#3601). A sign-in whose answer
// carries `mfa_enrollment_required` goes to the enrollment page first, and
// every page that signs someone in goes through `afterSignIn`.

const ROOT = join(import.meta.dir, '../..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')
const AUTH = 'storage/framework/defaults/resources/components/Dashboard/Auth'

describe('afterSignIn', () => {
  it('goes where it was headed when there is nothing to enroll', () => {
    expect(afterSignIn({ token: 't', user: {} }, '/models?page=2')).toBe('/models?page=2')
    expect(afterSignIn(undefined, '/models')).toBe('/models')
    // Only `true` counts, not a truthy look-alike.
    expect(afterSignIn({ mfa_enrollment_required: 'true' }, '/models')).toBe('/models')
  })

  it('goes to enrollment first, carrying the destination along', () => {
    expect(MFA_ENROLLMENT_PAGE).toBe('/two-factor/setup')
    expect(afterSignIn({ mfa_enrollment_required: true }, '/models?page=2')).toBe('/two-factor/setup?next=%2Fmodels%3Fpage%3D2')
    expect(afterSignIn({ mfa_enrollment_required: true }, '/')).toBe('/two-factor/setup')
    expect(afterSignIn({ mfa_enrollment_required: true }, undefined)).toBe('/two-factor/setup')
  })

  it('never carries a destination that leaves the site, or loops back to enrollment', () => {
    expect(afterSignIn({ mfa_enrollment_required: true }, '//evil.example/x')).toBe('/two-factor/setup')
    expect(afterSignIn({ mfa_enrollment_required: true }, 'https://evil.example/x')).toBe('/two-factor/setup')
    expect(afterSignIn({ mfa_enrollment_required: true }, '/two-factor/setup?next=%2Fmodels')).toBe('/two-factor/setup')
  })

  it('goes to the password change first, before enrollment when both are due', () => {
    expect(afterSignIn({ password_change_required: true }, '/models?page=2')).toBe('/password/change?next=%2Fmodels%3Fpage%3D2')
    expect(afterSignIn({ password_change_required: true, mfa_enrollment_required: true }, '/')).toBe('/password/change')
    expect(afterSignIn({ password_change_required: true }, '/password/change?next=%2Fmodels')).toBe('/password/change')
    expect(afterSignIn({ password_change_required: true }, '//evil.example/x')).toBe('/password/change')
  })

  it('matches the path the server refuses with and redirects to', () => {
    expect(read('storage/framework/core/auth/src/password-change.ts')).toContain(`export const PASSWORD_CHANGE_PATH = '${PASSWORD_CHANGE_PAGE}'`)
    expect(read('storage/framework/core/auth/src/mfa.ts')).toContain(`export const MFA_ENROLLMENT_PATH = '${MFA_ENROLLMENT_PAGE}'`)
  })
})

describe('the pages', () => {
  it('send a password, sign-in link, provider or new account to enrollment when the answer says so', () => {
    const login = read(`${AUTH}/LoginDashboard.stx`)
    // Every sign-in path: password, 2FA code, passkey, and provider hand-off.
    // A 2FA code or passkey satisfies MFA, but can still carry password_change_required.
    expect(login.match(/navigate\(afterSignIn\(result, safeRedirect\(\)\)/g)?.length).toBe(4)
    expect(read(`${AUTH}/RegisterDashboard.stx`)).toContain('navigate(afterSignIn(result, safeRedirect())')
    expect(read(`${AUTH}/MagicLink.stx`)).toContain('navigate(afterSignIn(body, redirectTarget())')
  })

  it('serve the enrollment page on the site and on the dashboard', () => {
    const site = read('storage/framework/defaults/resources/views/two-factor/setup.stx')
    expect(site).toContain('definePageMeta({ middleware: [\'auth\'] })')
    expect(site).toContain('<TwoFactorSetupDashboard')
    expect(read('storage/framework/defaults/views/dashboard/two-factor/setup.stx')).toContain('<TwoFactorSetupDashboard />')
  })

  it('serve the password change page on the site and on the dashboard, through a route it can reach', () => {
    const site = read('storage/framework/defaults/resources/views/password/change.stx')
    expect(site).toContain('definePageMeta({ middleware: [\'auth\'] })')
    expect(site).toContain('<ChangePasswordDashboard />')
    expect(read('storage/framework/defaults/views/dashboard/password/change.stx')).toContain('<ChangePasswordDashboard />')
    expect(read(`${AUTH}/ChangePasswordDashboard.stx`)).toContain(`dashboardApi('/me/password'`)
    expect(read('storage/framework/defaults/routes/auth.ts')).toMatch(/route\.put\('\/me\/password'[^\n]*\.middleware\('auth:changing-password'\)/)
  })

  it('enroll only through routes an account that has to enroll can reach', () => {
    const page = read(`${AUTH}/TwoFactorSetupDashboard.stx`)
    const routes = read('storage/framework/defaults/routes/auth.ts')
    // A type argument may nest one (`Parameters<...>[0]`), so it ends at the `>(` before the path.
    const called = [...page.matchAll(/dashboardApi(?:<.*?>)?\('([^']+)'/g)].map(match => match[1])
    expect(called.sort()).toEqual(['/auth/passkeys/registration', '/auth/passkeys/registration/options', '/enable-two-factor', '/generate-two-factor-secret', '/two-factor'])
    for (const path of called)
      expect(routes, path).toMatch(new RegExp(`route\\.(get|post)\\('${path.replace(/[/.]/g, '\\$&')}'[^\\n]*\\.middleware\\('auth:enrolling'\\)`))
  })
})
