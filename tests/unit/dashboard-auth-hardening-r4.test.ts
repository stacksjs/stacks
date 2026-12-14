import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { dashboardCapabilities } from '../../storage/framework/defaults/app/Actions/Dashboard/Auth/dashboard-capabilities'
import { clearDashboardClientCaches, describeAuthError } from '../../storage/framework/defaults/functions/auth'

const ROOT = join(import.meta.dir, '../..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

describe('Round 4 Phase 1c: Auth actions, PAT RBAC, passkey CSRF, logout, MagicLink 2FA & client auth', () => {
  it('enforces RBAC on privileged PAT scopes, full-account access on ListTokens, and no-store on 2FA challenge', () => {
    const createToken = read('storage/framework/defaults/app/Actions/Auth/CreateTokenAction.ts')
    expect(createToken).toContain('PRIVILEGED_TOKEN_SCOPES')
    expect(createToken).toContain('getUserRoles(Number(user.id))')
    expect(createToken).toContain('Only administrators may mint tokens with privileged scopes.')

    const listTokens = read('storage/framework/defaults/app/Actions/Auth/ListTokensAction.ts')
    expect(listTokens).toContain('hasFullAccountAccess(request)')
    expect(listTokens).toContain("'Cache-Control': 'private, no-store'")

    const loginAction = read('storage/framework/defaults/app/Actions/Auth/LoginAction.ts')
    expect(loginAction).toMatch(/decision\.kind === 'challenge'[\s\S]*?'Cache-Control': 'private, no-store'/)
  })

  it('rotates CSRF on passkey logins, checks verification.verified, and bounds password length on 2FA/passkey actions', () => {
    const passkeyAuth = read('storage/framework/defaults/app/Actions/Auth/PasskeyAuthenticationAction.ts')
    expect(passkeyAuth).toContain('createCsrfCookie(csrfRequest(request))')
    expect(passkeyAuth).toContain('access_token: session.token')
    expect(passkeyAuth).toContain('refresh_token: session.refreshToken')

    const verifyAuth = read('storage/framework/defaults/app/Actions/Auth/VerifyAuthenticationAction.ts')
    expect(verifyAuth).toContain('createCsrfCookie(csrfRequest(request))')

    const verifyReg = read('storage/framework/defaults/app/Actions/Auth/VerifyRegistrationAction.ts')
    expect(verifyReg).toContain('if (!verification.verified)')

    const disable2fa = read('storage/framework/defaults/app/Actions/Auth/DisableTwoFactorAction.ts')
    expect(disable2fa).toContain('.max(PASSWORD_MAX_LENGTH)')

    const destroyPasskey = read('storage/framework/defaults/app/Actions/Auth/PasskeyDestroyAction.ts')
    expect(destroyPasskey).toContain('password.length <= PASSWORD_MAX_LENGTH')
  })

  it('destroys both bearer token and session_id DB session on logout and falls back to session_id in MeAction', () => {
    const authCore = read('storage/framework/core/auth/src/authentication.ts')
    expect(authCore).toContain("const sessionId = currentRequest?.cookie?.('session_id')")
    expect(authCore).toContain('if (bearerToken)\n      await this.revokeToken(bearerToken)\n    if (sessionId)\n      await sessionLogout(sessionId)')

    const logout = read('storage/framework/defaults/app/Actions/Auth/LogoutAction.ts')
    expect(logout).toContain("result.headers.append('Set-Cookie', clearAuthCookie({ name: 'session_id' }))")
    expect(logout).not.toContain('if (usesDatabaseSession)')

    const me = read('storage/framework/defaults/app/Actions/Dashboard/Auth/MeAction.ts')
    expect(me).toContain("if (!user) {\n          const sessionId = readCookie('session_id')")
  })

  it('normalizes mixed-case roles in dashboardCapabilities and handles string[] errors in describeAuthError', () => {
    expect(dashboardCapabilities(['Admin']).sidebarOrder).toBe(true)
    expect(dashboardCapabilities([' OWNER ']).sidebarOrder).toBe(true)

    expect(describeAuthError({ errors: { email: ['Email is already taken.'] as any } }, 'Fallback')).toBe('Email is already taken.')
    expect(describeAuthError({ errors: { email: [{ message: 'Invalid email' }] } }, 'Fallback')).toBe('Invalid email')

    const removed: string[] = []
    const prevStorage = (globalThis as any).sessionStorage
    ;(globalThis as any).sessionStorage = {
      removeItem: (key: string) => removed.push(key),
    }
    try {
      clearDashboardClientCaches()
    }
    finally {
      ;(globalThis as any).sessionStorage = prevStorage
    }
    expect(removed).toContain('stacks_impersonation')
    expect(removed).toContain('stacks-dashboard-auth')
  })

  it('hardens MagicLink 2FA, AccessTokens double-submit/scopes/UTC dates, ResetPasswordDashboard, ImpersonationBanner, and Login', () => {
    const magic = read('storage/framework/defaults/resources/components/Dashboard/Auth/MagicLink.stx')
    expect(magic).toContain('<TwoFactorLogin')
    expect(magic).toContain('isTwoFactorChallenge(')
    expect(magic).toContain('{ replace: true, reload: true }')

    const tokens = read('storage/framework/defaults/resources/components/Dashboard/Auth/AccessTokens.stx')
    expect(tokens).toContain('parseDashboardDate')
    expect(tokens).toContain('if (creating())')
    expect(tokens).toContain('if (id === null || revoking() !== null)')
    expect(tokens).toContain(':canGrantPrivileged="authStore.isAdmin()"')

    const tokenDialog = read('storage/framework/defaults/resources/components/Dashboard/Auth/AccessTokenCreateDialog.stx')
    expect(tokenDialog).toContain('if (busy())')
    expect(tokenDialog).toContain('canGrantPrivileged')

    const reset = read('storage/framework/defaults/resources/components/Dashboard/Auth/ResetPasswordDashboard.stx')
    expect(reset).toContain('DashboardApiError')
    expect(reset).toContain('err.status === 400 || err.status === 404 || err.status === 422')
    expect(reset).toContain("searchParams.get('token')")
    expect(reset).toContain(':email="email()"')

    const resetView = read('storage/framework/defaults/resources/components/Dashboard/Auth/ResetPassword.stx')
    expect(resetView).toContain("useReactiveProp<string>('email', '')")
    expect(resetView).toContain('autocomplete="username"')

    const resetQueryPage = read('storage/framework/defaults/resources/views/reset-password.stx')
    expect(resetQueryPage).toContain('<ResetPasswordDashboard')

    const banner = read('storage/framework/defaults/resources/components/Dashboard/ImpersonationBanner.stx')
    expect(banner).toContain('if (authStore.unauthenticated())')

    const loginDash = read('storage/framework/defaults/resources/components/Dashboard/Auth/LoginDashboard.stx')
    expect(loginDash).toContain('config.auth?.passkeys?.enabled === true')
    expect(loginDash).toContain("if (!hash.includes('stx_handoff='))")

    const authFn = read('storage/framework/defaults/functions/auth.ts')
    expect(authFn).toContain('const sentToken = token.value')
    expect(authFn).toContain('?redirect=${encodeURIComponent(currentPath)}')
  })
})
