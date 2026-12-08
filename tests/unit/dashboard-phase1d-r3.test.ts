import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { formatHomeMoney, formatHomeRevenueSummary } from '../../storage/framework/defaults/app/Actions/Dashboard/DashboardHomeAction'
import { resolveDashboardApiAccessGroup } from '../../storage/framework/defaults/routes/dashboard-api'

const ROOT = join(import.meta.dir, '../..')

function readFile(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8')
}

describe('Phase 1d: Home revenue, per-group access, BugHQ IDs, team seats, and FS write guards', () => {
  it('formats minor-unit order amounts and multi-currency revenue summaries accurately', () => {
    expect(formatHomeMoney(1999, 'USD')).toBe('$19.99')
    expect(formatHomeMoney(0, 'USD')).toBe('$0.00')
    expect(formatHomeMoney(2500, 'BAD_CODE')).toBe('25.00 BAD_CODE')

    expect(formatHomeRevenueSummary(new Map())).toBe('$0.00')
    expect(formatHomeRevenueSummary(new Map([['USD', 125000]]))).toBe('$1,250.00')
    const multi = formatHomeRevenueSummary(new Map([['USD', 1999], ['EUR', 1000]]))
    expect(multi).toContain('$19.99')
    expect(multi).toContain('10.00')
  })

  it('maps delegable dashboard API routes to access groups while keeping admin-only routes restricted', () => {
    expect(resolveDashboardApiAccessGroup('/api/dashboard/commerce/orders')).toBe('/api/commerce')
    expect(resolveDashboardApiAccessGroup('/api/dashboard/posts')).toBe('/cms')
    expect(resolveDashboardApiAccessGroup('/api/dashboard/blog/{slug}')).toBe('/cms')
    expect(resolveDashboardApiAccessGroup('/api/dashboard/models/{slug}')).toBe('/models')
    expect(resolveDashboardApiAccessGroup('/api/dashboard/deployments')).toBe('/deployments')
    expect(resolveDashboardApiAccessGroup('/api/dashboard/jobs')).toBe('/jobs')
    expect(resolveDashboardApiAccessGroup('/api/dashboard/queries')).toBe('/api/queries')

    // Strictly admin-only routes must not inherit delegable groups
    expect(resolveDashboardApiAccessGroup('/api/dashboard/deployments/script')).toBeUndefined()
    expect(resolveDashboardApiAccessGroup('/api/dashboard/environment')).toBeUndefined()
    expect(resolveDashboardApiAccessGroup('/api/dashboard/rbac/users/{id}/roles')).toBeUndefined()
    expect(resolveDashboardApiAccessGroup('/api/dashboard/operations/migrations/apply')).toBeUndefined()
    expect(resolveDashboardApiAccessGroup('/api/dashboard/security/quarantine')).toBeUndefined()
  })

  it('verifies BugHQ string ID support, team seat check on resend, and FS write guards', () => {
    const errorShow = readFile('storage/framework/defaults/app/Actions/Monitoring/ErrorShowAction.ts')
    expect(errorShow).toContain('/^[A-Za-z0-9_:-]{1,128}$/')
    expect(errorShow).not.toContain('getParamAsInt')

    const resend = readFile('storage/framework/defaults/app/Actions/Dashboard/Teams/TeamInvitationResendAction.ts')
    expect(resend).toContain('assertTeamSeatAvailable')
    expect(resend).toContain('team_members')
    expect(resend).toContain('db.transaction')

    for (const rel of [
      'storage/framework/defaults/app/Actions/Dashboard/Library/CreateFunction.ts',
      'storage/framework/defaults/app/Actions/Dashboard/Library/CreateComponent.ts',
    ]) {
      const src = readFile(rel)
      expect(src).toContain('isLocalDeployment()')
      expect(src).toContain('name.length > 80')
    }

    for (const rel of [
      'storage/framework/defaults/app/Actions/Blog/BlogStoreAction.ts',
      'storage/framework/defaults/app/Actions/Blog/BlogUpdateAction.ts',
      'storage/framework/defaults/app/Actions/Blog/BlogDestroyAction.ts',
    ]) {
      const src = readFile(rel)
      expect(src).toContain('requireDashboardAdmin')
      expect(src).toContain('dashboardOperationalError')
    }

    const blogAdmin = readFile('storage/framework/core/actions/src/blog-admin.ts')
    expect(blogAdmin).toContain('slug.length > 80')
    expect(blogAdmin).toContain('randomUUID()')
  })
})
