import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { shouldDelegateDashboardRequest } from '../../storage/framework/core/actions/src/dev/dashboard-request-routing'
import { decideDashboardAccess, isDelegatedRequest } from '../../storage/framework/core/actions/src/serve/dashboard-gate'

const ROOT = join(import.meta.dir, '../..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

describe('Round 4 Phase 1b: Prod/dev dashboard CSRF, Bearer /me delegation, security headers, scopes & tray', () => {
  it('delegates FRAMEWORK_API_PATHS and /payments/* in both production gate and dev routing', async () => {
    const apiPaths = ['/me', '/me/data-export', '/two-factor', '/auth/passkeys', '/auth/tokens', '/auth/abilities', '/auth/oauth/clients', '/auth/oauth/connections', '/up', '/payments/checkout']
    for (const path of apiPaths) {
      expect(isDelegatedRequest('GET', path), `prod ${path}`).toBe(true)
      expect(shouldDelegateDashboardRequest(path, 'GET'), `dev ${path}`).toBe(true)
      const decision = await decideDashboardAccess({ method: 'GET', pathname: path, token: undefined }, async () => null)
      expect(decision).toEqual({ allow: true, reason: 'delegated' })
    }

    // Normal dashboard pages remain gated without session
    const pageDecision = await decideDashboardAccess({ method: 'GET', pathname: '/models', token: undefined }, async () => null)
    expect(pageDecision).toEqual({ allow: false, reason: 'no-session' })
  })

  it('seeds CSRF cookies, enters request/view scopes, and handles client abort cleanly in serve/dashboard.ts', () => {
    const prod = read('storage/framework/core/actions/src/serve/dashboard.ts')
    expect(prod).toContain('seedCsrfPageResponse')
    expect(prod).toContain('installRequestScope()')
    expect(prod).toContain('runWithViewRequestScopes(req')
    expect(prod).toContain('buildStxRequestContext(req)')
    expect(prod).toContain('if (req.signal.aborted)')
  })

  it('applies security headers, no-store on HTML, body/timeout options, and request scopes in dev/dashboard.ts', () => {
    const dev = read('storage/framework/core/actions/src/dev/dashboard.ts')
    expect(dev).toContain('installRequestScope()')
    expect(dev).toContain('runWithViewRequestScopes(req')
    expect(dev).toContain('buildStxRequestContext(req)')
    expect(dev).toContain('applyViewSecurityHeaders(req, base, viewSecurityRules)')
    expect(dev).toContain("headers.set('cache-control', 'private, no-store')")
    expect(dev).toContain('serverRequestBodyOptions(config.server?.maxRequestBodySize)')
    expect(dev).toContain('idleTimeout: timeouts.idleTimeout')
  })

  it('hardens system-tray.ts against Windows cmd injection, DNS rebinding, CSRF, bad JSON, and failed startup', () => {
    const tray = read('storage/framework/core/actions/src/dev/system-tray.ts')
    expect(tray).not.toContain('cd /d ${project}')
    expect(tray).toContain('{ cwd: project, stdout: \'ignore\', stderr: \'ignore\' }')
    expect(tray).toContain('isAllowedDashboardHost(request, allowedOrigins)')
    expect(tray).toContain('sec-fetch-site')
    expect(tray).toContain('validateDevCsrfRequest(request)')
    expect(tray).toContain('seedCsrfPageResponse(req, res)')
    expect(tray).toContain('request.json().catch(() => null)')
    expect(tray).toContain('if (!serverReady)')

    const trayView = read('storage/framework/defaults/views/system-tray/index.stx')
    expect(trayView).toContain('x-csrf-token')
  })
})
