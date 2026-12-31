import { describe, expect, it } from 'bun:test'
import { dashboardSource } from './dashboard-source'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../..')

function readSource(relPath: string): string {
  return dashboardSource(resolve(ROOT, relPath), 'utf8')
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
    expect(dest).toMatch(/id="recovery-destination-lock"[^>]+:required="true"/)
    expect(dest).toContain('!/^\\d+$/.test(lockDays())')
    expect(dest).toContain('secretAccessKey.set(\'\')')
    expect(dest).toContain('encryptionKey.set(\'\')')
    expect(dest).toContain('if (!open())\n    resetForm()')

    const policy = readSource('storage/framework/defaults/resources/components/Dashboard/Operations/RecoveryPolicyDialog.stx')
    expect(policy).toContain('[keepLast(), expireAfterDays(), expectedRpoMinutes(), expectedRtoMinutes()]')
    expect(policy).toContain('!/^\\d+$/.test(value)')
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
    expect(src).toContain('!loading() && !operatorError() && !(data()?.events?.length)')
  })

  it('#116: MigrationDashboard hides Schema is current on error, uses ErrorBanner Retry, guards confirm() re-entrancy, and adds closable/ariaLabel', () => {
    const src = readSource('storage/framework/defaults/resources/components/Dashboard/Operations/MigrationDashboard.stx')
    expect(src).toContain('<ErrorBanner :message="errorMessage()" :loading="loading()" @retry="load" />')
    expect(src).toContain('!loading() && !errorMessage() && !(data()?.operations?.length)')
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

describe('Round 4 Commit 5b: Feature Dashboards P1 Fixes (#111 CI, #119-#128)', () => {
  it('#119 & #120: LiveTerminalOutput and LogsDashboard guard overlapping polls and preserve visible output on transient errors', () => {
    const term = readSource('storage/framework/defaults/resources/components/Dashboard/Deployments/LiveTerminalOutput.stx')
    expect(term).toContain('if (!showLoading && inFlight)')
    expect(term).not.toContain('<div :if="!loadError()" class="flex-1 min-h-0">')

    const logs = readSource('storage/framework/defaults/resources/components/Dashboard/Infrastructure/LogsDashboard.stx')
    expect(logs).toContain('if (!showLoading && inFlight)')
    expect(logs).toContain('if (showLoading && logs().length === 0)\n      clearData()')
    expect(logs).toContain('motion-safe:animate-spin')
  })

  it('#121: WebhooksDashboard locks one-time secret modal, disables busy inputs, resets pagination, and wires ConfirmDialog errors', () => {
    const src = readSource('storage/framework/defaults/resources/components/Dashboard/Webhooks/WebhooksDashboard.stx')
    expect(src).toContain(':closable="false"')
    expect(src).toContain(':showCloseButton="false"')
    expect(src).toContain(':page-reset-key="statusFilter()"')
    expect(src).toContain(':disabled="saving()"')
    expect(src).toContain(':error="rotateDialogError()"')
    expect(src).toContain(':error="deleteDialogError()"')
  })

  it('#111, #122 & #123: CI dashboard & drawer sanitize URLs, un-nest links from buttons, use semantic run buttons, and improve light-mode contrast', () => {
    const drawer = readSource('storage/framework/defaults/resources/components/Dashboard/Ci/CiRunHistoryDrawer.stx')
    expect(drawer).toContain('safeHttpUrl(run.url)')
    expect(drawer).toContain('safeHttpUrl(job.url)')
    expect(drawer).toContain(':aria-expanded="String(expandedRunId() === run.id)"')
    expect(drawer).toContain('role="alert"')
    expect(drawer).toContain('retryDrilldown()')

    const ci = readSource('storage/framework/defaults/resources/components/Dashboard/Ci/CiDashboard.stx')
    expect(ci).toContain('safeHttpUrl(repo.url)')
    expect(ci).toContain('safeHttpUrl(job.url)')
    expect(ci).not.toContain('role="button"\n        tabindex="0"')
    expect(ci).not.toContain('text-red-400/80')
    expect(ci).not.toContain('rgba(39,39,42,1)')
  })

  it('#124: PermissionsDashboard and AssignmentDrawer close on save, show drawer errors, reset on open, disable busy controls, and show role name', () => {
    const drawer = readSource('storage/framework/defaults/resources/components/Dashboard/Management/AssignmentDrawer.stx')
    expect(drawer).toContain('useReactiveProp(\'error\'')
    expect(drawer).toContain('role="alert"')
    expect(drawer).toContain(':disabled="busy() || loading()"')
    expect(drawer).toContain(':disabled="busy()"')

    const perms = readSource('storage/framework/defaults/resources/components/Dashboard/Management/PermissionsDashboard.stx')
    expect(perms).toContain('userDrawerError')
    expect(perms).toContain('roleDrawerError')
    expect(perms).toContain('${role.name} · Guard: ${role.guardName}')
    expect(perms).toContain('if (ok)\n        selectedUser.set(null)')
    expect(perms).toContain('if (ok)\n        selectedRole.set(null)')
  })

  it('#125: MailSettingsDashboard checks clear* in driverReady, wipes secret on clear, guards loadSeq, and supports Cmd/Ctrl+S', () => {
    const src = readSource('storage/framework/defaults/resources/components/Dashboard/Settings/MailSettingsDashboard.stx')
    expect(src).toContain('sendgridApiKeyConfigured() && !clearSendgridApiKey()')
    expect(src).toContain('mailgunApiKeyConfigured() && !clearMailgunApiKey()')
    expect(src).toContain('mailtrapTokenConfigured() && !clearMailtrapToken()')
    expect(src).toContain('if (clearSmtpPassword() && smtpPassword()) smtpPassword.set(\'\')')
    expect(src).toContain('const req = ++loadSeq')
    expect(src).toContain('event.key.toLowerCase() === \'s\'')
  })

  it('#126: BillingTransactionHistory avoids fabricating USD and BillingPlanSummary colors non-active statuses accurately', () => {
    const tx = readSource('storage/framework/defaults/resources/components/Dashboard/Billing/BillingTransactionHistory.stx')
    expect(tx).not.toContain('transaction.currency || \'USD\'')
    expect(tx).toContain('minor units')

    const plan = readSource('storage/framework/defaults/resources/components/Dashboard/Billing/BillingPlanSummary.stx')
    expect(plan).toContain('function statusBadgeClass(')
    expect(plan).toContain('past_due')
    expect(plan).toContain('canceled')
  })

  it('#127: BuddyAssistant enforces 3-char minimum in sendMessage, avoids initial config flash, hides suggestions on error, and wires ConfirmDialog error', () => {
    const src = readSource('storage/framework/defaults/resources/components/Dashboard/Buddy/BuddyAssistant.stx')
    expect(src).toContain('if (content.length < 3 || isSending() || !chatState()?.configured)')
    expect(src).toContain('Checking provider...')
    expect(src).toContain('!isLoading() && !loadError() && messages().length === 0')
    expect(src).toContain(':error="clearError()"')
  })

  it('#128: TeamPeopleDashboard reloads on teamId change, disables all role selects & invite controls while busy, and wires ConfirmDialog errors', () => {
    const src = readSource('storage/framework/defaults/resources/components/Dashboard/Teams/TeamPeopleDashboard.stx')
    expect(src).toContain('id !== lastLoadedTeamId')
    expect(src).toContain(':disabled="busyMemberId() !== null"')
    expect(src).toContain(':disabled="isInviting()"')
    expect(src).toContain(':error="removeError()"')
    expect(src).toContain(':error="revokeError()"')
  })
})
