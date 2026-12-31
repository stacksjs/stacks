import { describe, expect, it } from 'bun:test'
import { dashboardSource } from './dashboard-source'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '../..')
const COMP = join(ROOT, 'storage/framework/defaults/resources/components/Dashboard')

function read(rel: string): string {
  return dashboardSource(join(COMP, rel), 'utf8')
}

describe('Round 4 Feature Dashboards P2 Fixes (#129-#141)', () => {
  it('#129 RealtimeDashboard handles Connecting state, bounded scrollable event list with Clear, and status live region', () => {
    const src = read('Realtime/RealtimeDashboard.stx')
    expect(src).toContain("const isConnecting = derived(() => connectionStatus() === 'Connecting')")
    expect(src).toContain('role="status" aria-live="polite"')
    expect(src).toContain('<div :if="isConnecting()"')
    expect(src).toContain('Connecting...')
    expect(src).toContain('clearInspectorEvents')
    expect(src).toContain('overflow-y-auto max-h-96')
  })

  it('#130 SoftwareUpdateDashboard isolates pageFailure, updateDialogError, and restartDialogError', () => {
    const src = read('Settings/SoftwareUpdateDashboard.stx')
    expect(src).toContain("const pageFailure = state('')")
    expect(src).toContain("const updateDialogError = state('')")
    expect(src).toContain("const restartDialogError = state('')")
    expect(src).toContain(':error="updateDialogError()"')
    expect(src).toContain(':error="restartDialogError()"')
    expect(src).toContain('closeUpdateDialog()')
    expect(src).toContain('closeRestartDialog()')
    expect(src).not.toContain('const failure = state(')
  })

  it('#131 QuarantineDashboard adds page-reset-key, scoped ConfirmDialog errors/close guards, Inspect busy disables, and Clear filters', () => {
    const src = read('Security/QuarantineDashboard.stx')
    expect(src).toContain(":page-reset-key=\"searchQuery() + '|' + surfaceFilter() + '|' + verdictFilter()\"")
    expect(src).toContain(':error="restoreDialogError()"')
    expect(src).toContain(':error="forceRestoreDialogError()"')
    expect(src).toContain(':error="deleteDialogError()"')
    expect(src).toContain('closeRestoreDialog()')
    expect(src).toContain('closeForceRestoreDialog()')
    expect(src).toContain('closeDeleteDialog()')
    expect(src).toContain(':closable="!actionBusy()"')
    expect(src).toContain('Clear filters')
    expect(src).toContain('hasActiveFilters()')
  })

  it('#132 Detail views react to SPA route param changes with loadSeq and harden TeamInvitationDashboard', () => {
    const serverSrc = read('Infrastructure/ServerDetailsDashboard.stx')
    expect(serverSrc).toContain("const serverId = derived(() => String(route.params.id || ''))")
    expect(serverSrc).toContain('void loadServer(nextId)')

    const deploySrc = read('Deployments/DeploymentDetail.stx')
    expect(deploySrc).toContain("const deploymentId = derived(() => String(route.params.id || ''))")
    expect(deploySrc).toContain('let loadSeq = 0')
    expect(deploySrc).toContain('void loadDeployment(nextId)')

    const querySrc = read('Queries/QueryDetail.stx')
    expect(querySrc).toContain("const queryId = derived(() => String(route.params.id || ''))")
    expect(querySrc).toContain('let loadSeq = 0')
    expect(querySrc).toContain('void loadQuery(nextId)')

    const inviteSrc = read('Teams/TeamInvitationDashboard.stx')
    expect(inviteSrc).toContain('const isSwitching = state(false)')
    expect(inviteSrc).toContain('let loadSeq = 0')
    expect(inviteSrc).toContain('void loadInvitation(nextToken)')
    expect(inviteSrc).toContain(':loading="isSwitching()" :disabled="isSwitching()"')
    expect(inviteSrc).toContain(':loading="isLoading()" @retry="loadInvitation()"')
  })

  it('#133 Analytics views start loading=true, disable EventAnalytics inputs while recording, and react to WebAnalyticsBreakdown props', () => {
    expect(read('Analytics/SalesAnalytics.stx')).toContain('const isLoading = state(true)')
    expect(read('Analytics/CampaignAnalytics.stx')).toContain('const isLoading = state(true)')

    const eventSrc = read('Analytics/EventAnalytics.stx')
    expect(eventSrc).toContain('const isLoading = state(true)')
    expect(eventSrc).toContain(':disabled="isRecording()"')
    expect(eventSrc).toContain('grid-cols-1 sm:grid-cols-2')

    const breakdownSrc = read('Analytics/WebAnalyticsBreakdown.stx')
    expect(breakdownSrc).toContain('const isLoading = state(true)')
    expect(breakdownSrc).toContain('const nextScope = scope()')
    expect(breakdownSrc).toContain('void loadAnalytics(nextScope)')
  })

  it('#134 AnalyticsMetricCharts guards non-finite tooltips and WebAnalyticsDashboard clears stale range breakdowns on error', () => {
    const chartsSrc = read('Analytics/AnalyticsMetricCharts.stx')
    expect(chartsSrc).toContain("typeof raw !== 'number' || !Number.isFinite(raw)")
    expect(chartsSrc).toContain('No data')

    const webSrc = read('Analytics/WebAnalyticsDashboard.stx')
    expect(webSrc).toContain('if (analytics()?.range !== analyticsRange())')
    expect(webSrc).toContain('pagesData.set([])')
    expect(webSrc).toContain('countriesData.set([])')
  })

  it('#135 DeploymentTable and DeploymentList wire :page-reset-key', () => {
    const tableSrc = read('Deployments/DeploymentTable.stx')
    expect(tableSrc).toContain("const pageResetKey = useReactiveProp('pageResetKey', '')")
    expect(tableSrc).toContain(':page-reset-key="pageResetKey()"')

    const listSrc = read('Deployments/DeploymentList.stx')
    expect(listSrc).toContain(":page-reset-key=\"status() + '|' + search()\"")
  })

  it('#136 QueryDashboard checks dropdown filters in empty state and uses data-stx-link for query detail links', () => {
    const src = read('Queries/QueryDashboard.stx')
    expect(src).toContain('hasActiveFilters')
    expect(src).toContain('clearFilters')
    expect(src).toContain('<a :href="queryDetailsPath(query.id)" data-stx-link')
  })

  it('#137 NotificationDeliveries & History catch retry errors into ConfirmDialog, use dynamic channel label, ariaExpanded, and flex-wrap pager', () => {
    const delivSrc = read('Notifications/NotificationDeliveries.stx')
    expect(delivSrc).toContain('function channelLabel(')
    expect(delivSrc).toContain("channelLabel(channel())")
    expect(delivSrc).toContain(':ariaExpanded="String(showFilters())"')
    expect(delivSrc).toContain(':error="retryError()"')
    expect(delivSrc).not.toContain("channel === 'email' ? 'email' : 'SMS'")

    const histSrc = read('Notifications/NotificationDeliveryHistory.stx')
    expect(histSrc).toContain(':error="retryError()"')
    expect(histSrc).toContain('flex flex-wrap gap-3 items-center justify-between mt-4')
    expect(histSrc).toContain('flex flex-wrap gap-2 items-center')
  })

  it('#138 AuditDashboard cancels debounced search on filter reset and component destroy', () => {
    const src = read('Operations/AuditDashboard.stx')
    expect(src).toContain('function cancelAppAuditSearch()')
    expect(src).toContain('const scheduleAppAuditSearch = useDebounce(')
    expect(src).toContain('scheduleAppAuditSearch.cancel()')
    expect(src).toContain('function resetAppFilters(): void {\n  cancelAppAuditSearch()')
    expect(src).toContain('onDestroy(() => {\n  cancelAppAuditSearch()\n})')
  })

  it('#139 Scheduler, Change, Recovery, and Queue dashboards fix task confirmation copy, single-button spinner, re-entrancy, skeletons, and mobile headers', () => {
    const schedSrc = read('Operations/SchedulerDashboard.stx')
    expect(schedSrc).toContain('if (!pending || busyTask())')
    expect(schedSrc).toContain("pendingAction()?.name || 'scheduled task'")
    expect(schedSrc).toContain(':error="confirmError()"')

    const changeSrc = read('Operations/ChangeDashboard.stx')
    expect(changeSrc).toContain("const busyDecision = state<'approved' | 'rejected' | ''>('')")
    expect(changeSrc).toContain(":loading=\"busyDecision() === 'rejected'\"")
    expect(changeSrc).toContain(":loading=\"busyDecision() === 'approved'\"")

    const recSrc = read('Operations/RecoveryDashboard.stx')
    expect(recSrc).toContain('if (destinationBusy())')
    expect(recSrc).toContain('if (policyBusy())')
    expect(recSrc).toContain('if (!point || restoreBusy())')
    expect(recSrc).toContain(':loading="isLoading()" :busyId="busyId"')
    expect(recSrc).toContain('<RecoveryJobList :jobs="data()?.jobs || []" :loading="isLoading()" />')
    expect(recSrc).toContain(':error="retentionError()"')
    expect(read('Operations/RecoveryPointTable.stx')).toContain("const loading = useReactiveProp('loading', false)")
    expect(read('Operations/RecoveryJobList.stx')).toContain('SkeletonList label="Loading recovery jobs"')

    const queueSrc = read('Queue/QueueDashboard.stx')
    expect(queueSrc).toContain(':error="retryError()"')
    expect(queueSrc).toContain('closeRetryFailed')
    expect(queueSrc).toContain('flex flex-wrap gap-2 items-center')
    expect(queueSrc).toContain('flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between')
  })

  it('#140 Health, Insights, and Servers dashboards fix uptime(0), mobile grid-cols-4, skeleton flash, and search empty description', () => {
    const healthSrc = read('Infrastructure/HealthDashboard.stx')
    expect(healthSrc).toContain('!Number.isFinite(value) || value <= 0')
    expect(healthSrc).toContain('Math.max(1, Math.round(value))}s')

    const insightsSrc = read('Infrastructure/InsightsDashboard.stx')
    expect(insightsSrc).toContain('grid-cols-2 sm:grid-cols-4')
    expect(insightsSrc).toContain('SkeletonList label="Loading queue telemetry"')
    expect(insightsSrc).toContain('SkeletonList label="Loading cache telemetry"')

    const serversSrc = read('Infrastructure/ServersDashboard.stx')
    expect(serversSrc).toContain("search().trim() ? 'Try clearing or adjusting your search filter.'")
  })

  it('#141 Dns, Error, DeploymentList, and Environment dashboards fix mobile header/footer wrapping, modal grid/closable, and SPA settings link', () => {
    const dnsSrc = read('Infrastructure/DnsDashboard.stx')
    expect(dnsSrc).toContain('<div class="flex flex-wrap gap-2 items-center">')
    expect(dnsSrc).toContain('<Button tag="a" href="/settings/config/dns">Edit in Settings</Button>')
    expect(read('UI/Button.stx')).toContain(':data-stx-link="spaLinkAttr()"')

    const errSrc = read('Monitoring/ErrorDashboard.stx')
    expect(errSrc).toContain('grid-cols-1 sm:grid-cols-3')
    expect(errSrc).toContain(':closable="!mutating()"')
    expect(errSrc).toContain('retryLoad()')
    expect(errSrc).toContain('flex flex-wrap gap-2 items-center justify-between w-full')

    const envSrc = read('Environment/EnvironmentDashboard.stx')
    expect(envSrc).toContain('<div class="flex flex-wrap gap-2">')
  })
})
