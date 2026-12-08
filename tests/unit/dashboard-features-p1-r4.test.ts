import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../..')

function readSource(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), 'utf8')
}

describe('Round 4 Commit 5a: Feature Dashboards P1 Fixes (#110-#118)', () => {
  it('#110: NotificationDeliveryOverview openDelivery accepts direct row payload or CustomEvent', () => {
    const src = readSource('storage/framework/defaults/resources/components/Dashboard/Notifications/NotificationDeliveryOverview.stx')
    expect(src).toContain('payload instanceof CustomEvent ? payload.detail : payload')
    expect(src).toContain('selectedDelivery.set(delivery)')
  })

  it('#111: PackagesDashboard and GitHubIssuesDashboard route external URLs through safeHttpUrl()', () => {
    const pkgs = readSource('storage/framework/defaults/resources/components/Dashboard/Library/PackagesDashboard.stx')
    expect(pkgs).toContain('import { safeHttpUrl }')
    expect(pkgs).toContain('url: safeHttpUrl(pkg.url)')

    const gh = readSource('storage/framework/defaults/resources/components/Dashboard/Projects/GitHubIssuesDashboard.stx')
    expect(gh).toContain('import { safeHttpUrl }')
    expect(gh).toContain(':href="safeHttpUrl(issue.url) || undefined"')
  })

  it('#112 & #113: Recovery dialogs reset state/credentials on close, invalidate stale plans, and disable Preview/Execute properly', () => {
    const restore = readSource('storage/framework/defaults/resources/components/Dashboard/Operations/RecoveryRestoreDialog.stx')
    expect(restore).toContain('function resetForm()')
    expect(restore).toContain('emit(\'invalidate\')')
    expect(restore).toContain(':disabled="busy() || !targetName().trim()"')
    expect(restore).toContain(':disabled="!canExecute()"')

    const recovery = readSource('storage/framework/defaults/resources/components/Dashboard/Operations/RecoveryDashboard.stx')
    expect(recovery).toContain('@invalidate="restorePlan.set(null)"')

    const dest = readSource('storage/framework/defaults/resources/components/Dashboard/Operations/RecoveryDestinationDialog.stx')
    expect(dest).toContain('secretAccessKey.set(\'\')')
    expect(dest).toContain('encryptionKey.set(\'\')')
    expect(dest).toContain('if (!open())\n    resetForm()')

    const policy = readSource('storage/framework/defaults/resources/components/Dashboard/Operations/RecoveryPolicyDialog.stx')
    expect(policy).toContain('if (!open())\n    resetForm()')
  })

  it('#114: DeploymentList validates rollback confirmation string, invalidates plan on target change, and guards modals/re-entrancy', () => {
    const src = readSource('storage/framework/defaults/resources/components/Dashboard/Deployments/DeploymentList.stx')
    expect(src).toContain('rollbackConfirmMatches')
    expect(src).toContain(':disabled="isRollingBack() || !rollbackConfirmMatches()"')
    expect(src).toContain('rollbackPlan.set(null)')
    expect(src).toContain(':closable="!isRollingBack()"')
    expect(src).toContain(':closable="!(isStarting() || isPreviewing())"')
  })

  it('#115: AuditDashboard renders ErrorBanner on both tabs and never shows Verified when appAudit is null', () => {
    const src = readSource('storage/framework/defaults/resources/components/Dashboard/Operations/AuditDashboard.stx')
    expect(src).toContain('<ErrorBanner :message="operatorError()"')
    expect(src).toContain('<ErrorBanner :message="appError()"')
    expect(src).toContain('appAudit() === null ? \'-\'')
    expect(src).toContain('!loading() && !operatorError() && !data()?.events.length')
  })

  it('#116: MigrationDashboard hides Schema is current on error, uses ErrorBanner Retry, guards confirm() re-entrancy, and adds closable/ariaLabel', () => {
    const src = readSource('storage/framework/defaults/resources/components/Dashboard/Operations/MigrationDashboard.stx')
    expect(src).toContain('<ErrorBanner :message="errorMessage()" :loading="loading()" @retry="load" />')
    expect(src).toContain('!loading() && !errorMessage() && !data()?.operations.length')
    expect(src).toContain('if (busy() || !current || !kind || !confirmationMatches()) return')
    expect(src).toContain(':closable="busy() === \'\'"')
    expect(src).toContain('ariaLabel="Typed confirmation"')
  })

  it('#117: BillingSettings shows ErrorBanner when loading fails instead of false Sign in to view billing', () => {
    const src = readSource('storage/framework/defaults/resources/components/Dashboard/Billing/BillingSettings.stx')
    expect(src).toContain('<ErrorBanner :if="!loading() && loadError()"')
    expect(src).toContain(':else-if="!loading() && !authenticated()"')
  })

  it('#118: DeployScript confirms before discarding dirty edits on Reload and registers beforeunload guard', () => {
    const src = readSource('storage/framework/defaults/resources/components/Dashboard/Deployments/DeployScript.stx')
    expect(src).toContain('confirmReloadOpen')
    expect(src).toContain('useEventListener(\'beforeunload\'')
    expect(src).toContain('Discard unsaved changes?')
  })
})
