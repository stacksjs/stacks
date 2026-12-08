import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DASHBOARD_ADMIN_ROLES, dashboardGroupMiddleware, resolveDashboardAccess } from '@stacksjs/router'
import { validateVideoProfile } from '../../storage/framework/defaults/app/Actions/Dashboard/Content/file-manager'
import { parsePageInput } from '../../storage/framework/defaults/app/Actions/Dashboard/Content/page-input'
import { buildRestoreTarget } from '../../storage/framework/defaults/app/Actions/Dashboard/Operations/RecoveryRestoreAction'

const ROOT = resolve(import.meta.dir, '../..')
const read = (rel: string): string => readFileSync(resolve(ROOT, rel), 'utf8')

describe('Round 4 Phase 1d: Route parity, audit/recovery/quarantine/content/cloud hardening', () => {
  it('shares DASHBOARD_ADMIN_ROLES across dashboardGroupMiddleware (#39)', () => {
    const emptyAccess = resolveDashboardAccess(undefined)
    expect(dashboardGroupMiddleware('/api/commerce', emptyAccess, ['auth'], { isLocal: false }))
      .toEqual(['auth', `role:${DASHBOARD_ADMIN_ROLES.join(',')}`])
    expect(DASHBOARD_ADMIN_ROLES).toEqual(['admin', 'superadmin', 'super-admin', 'owner'])
  })

  it('hardens AppAuditIndexAction and AuditIndexAction (#40)', () => {
    const appAudit = read('storage/framework/defaults/app/Actions/Dashboard/Operations/AppAuditIndexAction.ts')
    const auditIndex = read('storage/framework/defaults/app/Actions/Dashboard/Operations/AuditIndexAction.ts')

    expect(appAudit).toContain('requireDashboardAdmin(request)')
    expect(appAudit).not.toContain("fetchTableRows('model_audits').catch(() => [])")
    expect(appAudit).not.toContain("fetchTableRows('auth_privileged_audits').catch(() => [])")
    expect(appAudit).toContain('AUDIT_FORCE_VERIFY_COOLDOWN_MS')
    expect(appAudit).toContain('dashboardOperationalError(')

    expect(auditIndex).toContain('requireDashboardAdmin(request)')
    expect(auditIndex).toContain('private, no-store')
    expect(auditIndex).toContain('dashboardOperationalError(')
  })

  it('picks only explicit allowlisted restore target fields per recovery kind (#41)', () => {
    const hostileTarget = {
      restoreRoot: '/etc',
      command: 'rm -rf /',
      database: 'app_restore',
      instanceClass: 'db.t4g.medium',
      badField: '../traversal',
    }

    expect(buildRestoreTarget('volume', 'vol-1', false, hostileTarget)).toEqual({
      volumeName: 'vol-1',
      inPlace: false,
    })

    expect(buildRestoreTarget('logical_database', 'db-1', true, hostileTarget)).toEqual({
      targetId: 'db-1',
      dataServiceId: 'db-1',
      inPlace: true,
      database: 'app_restore',
    })

    expect(buildRestoreTarget('logical_database', 'db-1', false, { database: '../bad;drop' })).toEqual({
      targetId: 'db-1',
      dataServiceId: 'db-1',
      inPlace: false,
    })

    expect(buildRestoreTarget('managed_database', 'rds-1', false, hostileTarget)).toEqual({
      targetId: 'rds-1',
      inPlace: false,
      instanceClass: 'db.t4g.medium',
    })

    expect(buildRestoreTarget('files', 'fs-1', false, hostileTarget)).toEqual({
      targetId: 'fs-1',
      inPlace: false,
    })
  })

  it('enforces feature gates, monitoring gates, and rate-limit parity across dashboard routes (#42)', () => {
    const dash = read('storage/framework/defaults/routes/dashboard.ts')
    const api = read('storage/framework/defaults/routes/dashboard-api.ts')

    expect(dash).toContain("if (feature('marketing'))")
    expect(dash).toContain("listModelSources()?.some(model => model.name === 'Error')")
    expect(dash).toContain("route.post('/', 'Actions/Dashboard/Deployments/CreateDeployment').rateLimit(10, 'minute')")
    expect(dash).toContain("route.post('/preview', 'Actions/Dashboard/Deployments/PreviewDeployment').rateLimit(15, 'minute')")
    expect(dash).toContain("route.put('/script', 'Actions/Dashboard/Deployments/UpdateDeployScript').rateLimit(15, 'minute')")

    for (const exportPath of [
      '/api/dashboard/commerce/coupons/export',
      '/api/dashboard/commerce/gift-cards/export',
      '/api/dashboard/commerce/customers/export',
      '/api/dashboard/commerce/orders/export',
      '/api/dashboard/commerce/products/export',
      '/api/dashboard/commerce/payments/export',
      '/api/dashboard/commerce/print-logs/export',
    ]) {
      expect(api).toContain(`'${exportPath}': [15, 'minute']`)
    }

    expect(api).toContain("route.put('/environment', 'Actions/Dashboard/Infrastructure/EnvironmentUpdateAction').rateLimit(15, 'minute')")
    expect(api).toContain("route.post('/commerce/pos/checkout', 'Actions/Dashboard/Commerce/CommercePosCheckoutAction').rateLimit(30, 'minute')")
    expect(api).toContain("route.post('/commerce/payments/{id}/refund', 'Actions/Dashboard/Commerce/PaymentRefundAction').rateLimit(15, 'minute')")
    expect(api).toContain("route.post('/marketing/campaigns/{id}/send', 'Actions/Dashboard/Marketing/CampaignSendAction').rateLimit(10, 'minute')")
    expect(api).toContain("route.post('/files/reprocess', 'Actions/Dashboard/Content/FileReprocessAction').rateLimit(15, 'minute')")
    expect(api).toContain("route.post('/files/duplicates', 'Actions/Dashboard/Content/FileDuplicateAction').rateLimit(20, 'minute')")
    expect(api).toContain("route.post('/security/quarantine/{id}/restore', 'Actions/Dashboard/Security/QuarantineRestoreAction').rateLimit(15, 'minute')")
  })

  it('validates videoProfile strictly and strips unknown keys (#60)', () => {
    expect(validateVideoProfile(undefined)).toBeUndefined()
    expect(validateVideoProfile({ width: 1920, height: 1080, extra: 'drop-me', container: 'mp4' }))
      .toEqual({ width: 1920, height: 1080, container: 'mp4' })

    expect(() => validateVideoProfile('not-an-object')).toThrow(/must be an object/)
    expect(() => validateVideoProfile({ width: -1, height: 1080 })).toThrow(/width/)
    expect(() => validateVideoProfile({ width: 1920, height: Number.POSITIVE_INFINITY })).toThrow(/height/)
    expect(() => validateVideoProfile({ width: 1920, height: 1080, container: 'mkv' })).toThrow(/container/)
    expect(() => validateVideoProfile({ width: 1920, height: 1080, frameRate: 999 })).toThrow(/frameRate/)
  })

  it('rejects path traversal templates in parsePageInput (#61)', () => {
    const req = (fields: Record<string, unknown>) => ({
      get: (key: string) => fields[key],
    }) as any

    expect(parsePageInput(req({ title: 'About Us', template: 'landing_v2' }))).toEqual({
      data: { title: 'About Us', template: 'landing_v2' },
    })
    expect('message' in parsePageInput(req({ title: 'About Us', template: '../../etc/passwd' }))).toBe(true)
    expect('message' in parsePageInput(req({ title: 'About Us', template: 'sub/dir' }))).toBe(true)
  })

  it('guards QuarantineIndexAction and rejects symlinks / caps files in cloud-overview (#62, #63)', () => {
    const quarantine = read('storage/framework/defaults/app/Actions/Dashboard/Security/QuarantineIndexAction.ts')
    expect(quarantine).toContain('requireDashboardAdmin(request)')
    expect(quarantine).toContain('Math.min(limitRaw, 500)')
    expect(quarantine).toContain('Math.min(offsetRaw, 100_000)')

    const cloud = read('storage/framework/defaults/app/Actions/Dashboard/Cloud/cloud-overview.ts')
    expect(cloud).toContain('lstat')
    expect(cloud).toContain('metadata.isSymbolicLink()')
    expect(cloud).toContain('MAX_CLOUD_STATE_FILES = 200')
  })
})
