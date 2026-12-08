import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '../..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

describe('Phase 5c-1: false-healthy empty state prevention and ErrorBanner standardization', () => {
  it('Quarantine, Insights, ErrorDashboard, Queue, FileManager, and BillingSettings suppress false-healthy empty states on error', () => {
    expect(read('storage/framework/defaults/resources/components/Dashboard/Security/QuarantineDashboard.stx'))
      .toContain(':if="!errorMessage() || tableRows().length > 0"')

    const insights = read('storage/framework/defaults/resources/components/Dashboard/Infrastructure/InsightsDashboard.stx')
    expect(insights).toContain("loadError() ? 'Snapshot unavailable' : 'Loading current snapshot'")
    expect(insights).toContain('Request observations unavailable.')
    expect(insights).toContain('Slow query observations unavailable.')
    expect(insights).toContain('Application error telemetry unavailable.')

    expect(read('storage/framework/defaults/resources/components/Dashboard/Monitoring/ErrorDashboard.stx'))
      .toContain(':if="!loadError() || filteredErrors().length > 0"')

    const queue = read('storage/framework/defaults/resources/components/Dashboard/Queue/QueueDashboard.stx')
    expect(queue).toContain("'Checking queue'")
    expect(queue).toContain('!isLoading() && !loadError() && queueRows().length === 0')
    expect(queue).toContain('!isLoading() && !loadError() && !workersMigrated()')
    expect(queue).toContain('!isLoading() && !loadError() && workersMigrated() && workerRows().length === 0')

    const files = read('storage/framework/defaults/resources/components/Dashboard/Content/FileManagerDashboard.stx')
    expect(files).toContain(":else-if=\"!loadError() && viewMode() === 'grid'\"")
    expect(files).toContain('<div :else-if="!loadError()">')

    const billing = read('storage/framework/defaults/resources/components/Dashboard/Billing/BillingSettings.stx')
    expect(billing).toContain('<ErrorBanner :message="loadError()"')
    expect(billing).toContain('<template :if="!loadError()">')
  })

  it('feature dashboards use ErrorBanner with Retry and gate empty states behind !loadError()', () => {
    const withErrorBanner = [
      'storage/framework/defaults/resources/components/Dashboard/Jobs/JobDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Jobs/JobHistory.stx',
      'storage/framework/defaults/resources/components/Dashboard/Jobs/JobDetail.stx',
      'storage/framework/defaults/resources/components/Dashboard/Queries/QueryDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Teams/TeamPeopleDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Analytics/AnalyticsHub.stx',
      'storage/framework/defaults/resources/components/Dashboard/Analytics/WebAnalyticsBreakdown.stx',
      'storage/framework/defaults/resources/components/Dashboard/Analytics/CampaignAnalytics.stx',
      'storage/framework/defaults/resources/components/Dashboard/Analytics/EventAnalytics.stx',
      'storage/framework/defaults/resources/components/Dashboard/Kanban/KanbanBoardsDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Data/ActivityLog.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/CommentsDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/PagesDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/PostsDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/ContentTaxonomyDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/AuthorsDashboard.stx',
    ]
    for (const file of withErrorBanner)
      expect(read(file)).toContain('<ErrorBanner')

    const gatedEmptyStates = [
      'storage/framework/defaults/resources/components/Dashboard/Analytics/SalesAnalytics.stx',
      'storage/framework/defaults/resources/components/Dashboard/Analytics/WebAnalyticsDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/ContentDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/SeoDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Infrastructure/CloudDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Infrastructure/ServerlessDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Infrastructure/ServersDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Infrastructure/MailboxesDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/App/RequestsOverview.stx',
      'storage/framework/defaults/resources/components/Dashboard/App/SourceInventory.stx',
      'storage/framework/defaults/resources/components/Dashboard/Webhooks/WebhooksDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Management/PermissionsDashboard.stx',
    ]
    for (const file of gatedEmptyStates)
      expect(read(file)).toMatch(/!(?:loadError|error)\(\)/)
  })
})
