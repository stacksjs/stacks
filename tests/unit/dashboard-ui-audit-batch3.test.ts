import { describe, expect, it } from 'bun:test'
import { dashboardSource } from './dashboard-source'
import { resolve } from 'node:path'
import { sanitizeInboxHtml } from '../../storage/framework/defaults/app/Actions/Dashboard/Email/sanitize-inbox-html'
import { getDashboardSectionLanding } from '../../storage/framework/defaults/resources/functions/dashboard/section-landing'
import { buildDashboardSectionHubs } from '../../storage/framework/defaults/resources/functions/dashboard/section-navigation'
import { resolveSettingsPaneLabels } from '../../storage/framework/defaults/resources/functions/dashboard/settings-panes-server'
import { buildWebSidebarSections, resolveDashboardIcon } from '../../storage/framework/defaults/resources/functions/dashboard/sidebar'

function read(path: string): string {
  return dashboardSource(resolve(path), 'utf8')
}

describe('Dashboard UI Audit Batch 3', () => {
  it('themes ghost/outline buttons, pastel tile icons, and immersive top-bar text with tokens', () => {
    const css = read('storage/framework/defaults/styles/dashboard-theme.css')
    expect(css).toContain('html[data-dashboard-layout] [data-dashboard-button="ghost"]')
    expect(css).toContain('html[data-dashboard-layout] [data-dashboard-button="outline"]')
    expect(css).toContain('var(--dashboard-tile-text, var(--dashboard-accent-text, white))')
    expect(css).toContain('html[data-dashboard-theme="system-cleaner"]')
    expect(css).toContain('var(--dashboard-hero-text, #f6f1ff)')
    expect(css).toContain('input[type="checkbox"]:not(:disabled)')
    expect(css).toContain('input[type="checkbox"]:disabled')

    const records = read('storage/framework/defaults/resources/components/Dashboard/Models/ModelRecordsDashboard.stx')
    expect(records).toContain('cursor-pointer disabled:cursor-not-allowed')
  })

  it('themes MobileSidebar drawer surface and reserves header space for the close button', () => {
    const src = read('storage/framework/defaults/resources/components/Dashboard/MobileSidebar.stx')
    expect(src).toContain('data-dashboard-mobile-drawer')
    expect(src).toContain('var(--dashboard-window')
    expect(src).toContain('padding-right: 3rem')
    expect(src).not.toContain('window.')
    expect(src).not.toContain('document.')
  })

  it('keeps Table sortable headers uppercase, prevents clipping action cells, and labels pagination select', () => {
    const table = read('storage/framework/defaults/resources/components/Dashboard/UI/Table.stx')
    expect(table).toContain('tracking-wider uppercase')
    expect(table).toContain('w-px whitespace-nowrap')
    expect(table).toContain('aria-label="Rows per page"')

    const pagination = read('storage/framework/defaults/resources/components/Dashboard/UI/Pagination.stx')
    expect(pagination).toContain('aria-label="Items per page"')
  })

  it('gives ModelUploadInput an accessible preview link and broken-image fallback', () => {
    const upload = read('storage/framework/defaults/resources/components/Dashboard/Models/ModelUploadInput.stx')
    expect(upload).toContain('imageBroken')
    expect(upload).toContain('@error="imageBroken.set(true)"')
    expect(upload).toContain(":aria-label=\"'Open ' + (label() || fileName() || 'uploaded image')\"")
  })

  it('guards client preference, config editor, kanban, rbac, ci, and home stores against stale async races', () => {
    const prefs = read('storage/framework/defaults/views/dashboard/composables/useDashboardPreferences.ts')
    expect(prefs).toContain('let pendingRefresh = false')
    expect(prefs).toContain('let lastSent: DashboardPreferences | undefined')
    expect(prefs).toContain('pendingRefresh = true')

    const configEditor = read('storage/framework/defaults/views/dashboard/composables/useProjectConfigEditor.ts')
    expect(configEditor).toContain('let loadGeneration = 0')
    expect(configEditor).toContain('for (const editor of editors.values())')
    expect(configEditor).toContain('editor.reset()')

    const kanban = read('storage/framework/defaults/views/dashboard/stores/kanban.ts')
    expect(kanban).toContain('let sessionGeneration = 0')
    expect(kanban).toContain('if (currentBoard()?.id !== id)')
    expect(kanban).toContain('if (gen !== sessionGeneration)')

    const rbac = read('storage/framework/defaults/views/dashboard/stores/rbac.ts')
    expect(rbac.match(/if \(gen !== sessionGeneration\)/g)?.length ?? 0).toBeGreaterThanOrEqual(8)

    const ci = read('storage/framework/defaults/views/dashboard/stores/ci.ts')
    expect(ci).toContain('inFlightJobRuns')
    expect(ci).toContain('if (gen !== sessionGeneration || req !== drilldownRequest)')

    const homeFn = read('storage/framework/defaults/functions/dashboard.ts')
    expect(homeFn).toContain('let fetchGeneration = 0')
    expect(homeFn).toContain('if (req !== fetchGeneration)')
  })

  it('clears caches and notifies auth listeners when ImpersonationBanner ends impersonation', () => {
    const banner = read('storage/framework/defaults/resources/components/Dashboard/ImpersonationBanner.stx')
    expect(banner).toContain('clearDashboardClientCaches')
    expect(banner).toContain("useEventListener('stacks:auth-changed'")
    expect(banner).toContain("new Event('stacks:auth-changed')")
    expect(banner).toContain('if (authStore.unauthenticated())')

    const accountMenu = read('storage/framework/defaults/resources/components/Dashboard/DashboardAccountMenu.stx')
    expect(accountMenu).toContain('await authStore.load()')
    expect(accountMenu).not.toContain('await authStore.refresh()')
  })

  it('visually hides duplicate mac switch labels inside settings rows while keeping them accessible', () => {
    const css = read('storage/framework/defaults/styles/dashboard-theme.css')
    expect(css).toContain('.dashboard-settings [data-settings-row] .stx-mac-switch-label')
    expect(css).toContain('clip: rect(0, 0, 0, 0)')

    const appearance = read('storage/framework/defaults/resources/components/Dashboard/Settings/AppearanceSettingsDashboard.stx')
    expect(appearance).toContain('[data-settings-row] .stx-mac-switch-label')
    expect(appearance).not.toContain('display: none')

    const appIcon = read('storage/framework/defaults/resources/components/Dashboard/Settings/DashboardAppIconSettings.stx')
    expect(appIcon).toContain('clip: rect(0, 0, 0, 0)')
    expect(appIcon).not.toContain('display: none')
  })

  it('guards optional arrays and nested objects against partial payloads across dashboard pages', () => {
    const softwareUpdate = read('storage/framework/defaults/resources/components/Dashboard/Settings/SoftwareUpdateDashboard.stx')
    expect(softwareUpdate).toContain('Array.isArray(report()?.projects)')
    expect(softwareUpdate).toContain('Array.isArray(next?.projects)')

    const issues = read('storage/framework/defaults/resources/components/Dashboard/Projects/GitHubIssuesDashboard.stx')
    expect(issues).toContain('Array.isArray(next?.projects)')

    const searchEngine = read('storage/framework/defaults/resources/components/Dashboard/Search/SearchEngineDashboard.stx')
    expect(searchEngine).toContain('Array.isArray(model.searchable)')
    expect(searchEngine).toContain('(inventory()?.indexes?.length || 0)')

    const incident = read('storage/framework/defaults/resources/components/Dashboard/Operations/IncidentDashboard.stx')
    expect(incident).toContain('data()?.summary?.firing')
    expect(incident).toContain('!(data()?.alerts?.length)')

    const recovery = read('storage/framework/defaults/resources/components/Dashboard/Operations/RecoveryDashboard.stx')
    expect(recovery).toContain('data()?.destinations?.length')
    expect(recovery).toContain('data()?.policies?.length')

    const change = read('storage/framework/defaults/resources/components/Dashboard/Operations/ChangeDashboard.stx')
    expect(change).toContain('data()?.summary?.migrationChanges')
    expect(change).toContain('!(data()?.pendingReleases?.length)')

    const audit = read('storage/framework/defaults/resources/components/Dashboard/Operations/AuditDashboard.stx')
    expect(audit).toContain('!(data()?.events?.length)')
    expect(audit).toContain('appAudit()?.chainIntegrity?.chains?.length')

    const migration = read('storage/framework/defaults/resources/components/Dashboard/Operations/MigrationDashboard.stx')
    expect(migration).toContain('!(data()?.operations?.length)')
    expect(migration).toContain('data()?.summary?.pending')

    const deployPreview = read('storage/framework/defaults/resources/components/Dashboard/Deployments/DeploymentPreviewDialog.stx')
    expect(deployPreview).toContain('plan()?.operations?.length')
    expect(deployPreview).toContain('(operation.sites || []).join')
  })

  it('fixes WCAG accessibility issues, overlay tokens, and reduced-motion spinners', () => {
    const kanbanBoard = read('storage/framework/defaults/resources/components/Dashboard/Kanban/KanbanBoardDashboard.stx')
    expect(kanbanBoard).toContain(":aria-label=\"'New card title in ' + col.name\"")
    expect(kanbanBoard).toContain('aria-label="New column name"')

    const kanbanBoards = read('storage/framework/defaults/resources/components/Dashboard/Kanban/KanbanBoardsDashboard.stx')
    expect(kanbanBoards).toContain('<p :if="submitError()" role="alert"')

    const blog = read('storage/framework/defaults/resources/components/Dashboard/Content/BlogDashboard.stx')
    expect(blog).toContain(":aria-label=\"'View ' + row.title + ' (opens in new tab)'\"")

    const fileManager = read('storage/framework/defaults/resources/components/Dashboard/Content/FileManagerDashboard.stx')
    expect(fileManager).toContain(':aria-pressed="String(viewMode() === \'grid\')"')
    expect(fileManager).toContain(':aria-pressed="String(viewMode() === \'list\')"')
    expect(fileManager).not.toMatch(/<article[^>]*role="button"/)

    const giftCard = read('storage/framework/defaults/resources/components/Dashboard/Commerce/CommerceGiftCardDialog.stx')
    expect(giftCard).toContain('<p :if="balanceError()" role="alert"')

    const deploymentList = read('storage/framework/defaults/resources/components/Dashboard/Deployments/DeploymentList.stx')
    expect(deploymentList).toContain('<div :if="loadError()" role="alert"')

    const navbar = read('storage/framework/defaults/resources/components/Dashboard/Navbar.stx')
    expect(navbar).toContain('@click.prevent="openGlobalSearch()"')
    expect(navbar).toContain('data-dashboard-overlay="popover"')

    const picker = read('storage/framework/defaults/resources/components/Dashboard/Commerce/CommerceProductPicker.stx')
    expect(picker).toContain('aria-label="Matching products"')
    expect(picker).toContain('<p :if="searching()" role="status"')

    const dropdown = read('storage/framework/defaults/resources/components/Dashboard/UI/Dropdown.stx')
    expect(dropdown).toContain('data-dashboard-overlay="popover"')

    const switcher = read('storage/framework/defaults/resources/components/Dashboard/ProjectSwitcher.stx')
    expect(switcher).toContain('data-dashboard-overlay="popover"')

    const emailActivity = read('storage/framework/defaults/resources/components/Dashboard/Email/EmailActivityDashboard.stx')
    expect(emailActivity).toContain('<button type="button" :aria-pressed="String(timeRange() === \'day\')"')

    for (const file of [
      'storage/framework/defaults/resources/components/Dashboard/Content/BlogPostEditorDialog.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/PostEditorDialog.stx',
      'storage/framework/defaults/resources/components/Dashboard/Feedback/FeedbackForm.stx',
      'storage/framework/defaults/resources/components/Dashboard/Kanban/KanbanCardDialog.stx',
      'storage/framework/defaults/resources/components/Dashboard/Jobs/JobDetail.stx',
      'storage/framework/defaults/resources/components/Dashboard/Email/EmailActivityDashboard.stx',
    ]) {
      const src = read(file)
      expect(src).toContain('motion-safe:animate-spin')
      expect(src).not.toMatch(/(?<!motion-safe:)animate-spin/)
    }
  })

  it('keeps nav icons, Library featured landing, hidden section cards, and settings i18n keys consistent', () => {
    expect(resolveDashboardIcon('layout-table-01')).toBe('i-f7-square-on-square')
    expect(resolveDashboardIcon('calendar-03')).toBe('i-f7-calendar')
    expect(resolveDashboardIcon('mail-send-02')).toBe('i-f7-paperplane')

    const hubs = buildDashboardSectionHubs(buildWebSidebarSections())
    const libraryHub = hubs.find(hub => hub.id === 'library')
    expect(libraryHub).toBeDefined()
    const landing = getDashboardSectionLanding(libraryHub!, [], true)
    expect(landing.featured.some(card => card.href === '/dependencies')).toBe(true)

    const navCards = read('storage/framework/defaults/resources/components/Dashboard/UI/DashboardNavigationCards.stx')
    expect(navCards).toContain('useAppearance')
    expect(navCards).toContain('appearance.hiddenSections()')

    const settingsServer = read('storage/framework/defaults/resources/functions/dashboard/settings-panes-server.ts')
    expect(settingsServer).toContain("'dashboard.settings.environmentVariables'")
    expect(resolveSettingsPaneLabels()['/settings/environment']).toBe('Environment Variables')

    const sidebar = read('storage/framework/defaults/resources/functions/dashboard/sidebar.ts')
    expect(sidebar).toContain('const label = t(key, undefined, locale)')
    expect(sidebar).toMatch(/function appNavLabel[\s\S]*?try\s*\{[\s\S]*?catch\s*\{/)
  })

  it('strips email style/script/title blocks in sanitizeInboxHtml and polishes live browser audit findings', () => {
    const cleaned = sanitizeInboxHtml(
      '<html><head><title>Preview</title><style>@media only screen and (max-width: 620px) { .email-outer { width: 100%; } }</style></head><body><h1>Second</h1><p>Hello world</p><script>alert(1)</script></body></html>',
    )
    expect(cleaned).toContain('<h1>Second</h1>')
    expect(cleaned).toContain('<p>Hello world</p>')
    expect(cleaned).not.toContain('@media')
    expect(cleaned).not.toContain('.email-outer')
    expect(cleaned).not.toContain('alert(1)')
    expect(cleaned).not.toContain('Preview')

    const inboxSettings = read('storage/framework/defaults/resources/components/Dashboard/Email/InboxSettingsDashboard.stx')
    expect(inboxSettings).not.toMatch(/<select[^>]*class="[^"]*\bblock\b/)

    const eventAnalytics = read('storage/framework/defaults/resources/components/Dashboard/Analytics/EventAnalytics.stx')
    expect(eventAnalytics).not.toMatch(/<select[^>]*class="[^"]*\bblock\b/)

    const css = read('storage/framework/defaults/styles/dashboard-theme.css')
    expect(css).toContain('select:not(:disabled)')
    expect(css).toContain('select[data-ui-select]::picker-icon')
    expect(css).toContain('.dashboard-settings-source')

    const home = read('storage/framework/defaults/resources/components/Dashboard/Home/DashboardHome.stx')
    expect(home).toContain('minmax(min(100%, 11.5rem), 1fr)')
    expect(home).toContain('.overview-metrics > :last-child:nth-child(odd)')

    const statsCard = read('storage/framework/defaults/resources/components/Dashboard/UI/StatsCard.stx')
    expect(statsCard).toContain(':title="liveValue()"')
    expect(statsCard).toContain("String(liveValue() ?? '').length > 14")

    const toggle = read('storage/framework/defaults/resources/components/Dashboard/UI/Toggle.stx')
    expect(toggle).toContain('bg-black/25 dark:bg-white/25')

    const recordEdit = read('storage/framework/defaults/resources/components/Dashboard/Models/ModelRecordEdit.stx')
    expect(recordEdit).toContain('text-neutral-500 dark:text-neutral-400')

    const records = read('storage/framework/defaults/resources/components/Dashboard/Models/ModelRecordsDashboard.stx')
    expect(records).toContain('shadow-[-8px_0_12px_-8px_rgba(0,0,0,0.18)]')

    const jobTable = read('storage/framework/defaults/resources/components/Dashboard/Jobs/JobTable.stx')
    expect(jobTable).toContain('whitespace-nowrap dark:text-neutral-300">{{ job.duration')

    const modelsOverview = read('storage/framework/defaults/resources/components/Dashboard/Models/ModelsOverview.stx')
    expect(modelsOverview).toContain('sm:min-w-[11rem]')
  })

  it('guards full-dashboard live browser audit fixes across UI primitives, analytics, activity, queries, and overlays', async () => {
    const { dashboardAnalyticsFlow } = await import('../../storage/framework/core/actions/src/dashboard-analytics-flow')
    const flowSvg = dashboardAnalyticsFlow()
    expect(flowSvg).toContain('diagram-cylinder-rim')
    expect(flowSvg).toContain('light-dark(#eaf3ff, #17253a)')

    const analyticsHub = read('storage/framework/defaults/resources/components/Dashboard/Analytics/AnalyticsHub.stx')
    expect(analyticsHub).toContain('class="block h-5 w-5 {{ card.icon }}"')

    const css = read('storage/framework/defaults/styles/dashboard-theme.css')
    expect(css).toContain('.dashboard-analytics-empty > span')
    expect(css).toContain('html.dark,\nhtml[data-color-mode].dark')
    expect(css).toContain('.dashboard-settings-source .stx-ce-scroller')

    const table = read('storage/framework/defaults/resources/components/Dashboard/UI/Table.stx')
    expect(table).toContain('h-8 w-64 text-[13px]')
    expect(table).toContain('opacity-60 dark:opacity-50 i-hugeicons-arrow-up-down')

    const select = read('storage/framework/defaults/resources/components/Dashboard/UI/Select.stx')
    expect(select).toContain('leading-[30px]')
    expect(select).toContain('whitespace-nowrap')

    const button = read('storage/framework/defaults/resources/components/Dashboard/UI/Button.stx')
    expect(button).toContain('whitespace-nowrap')
    expect(button).toContain('disabled:opacity-55')

    const activityLog = read('storage/framework/defaults/resources/components/Dashboard/Data/ActivityLog.stx')
    expect(activityLog).not.toContain('<div :if="!loading() && filteredRecords().length > 0">')
    expect(activityLog).toContain(':loading="loading()"')

    const jobHistory = read('storage/framework/defaults/resources/components/Dashboard/Jobs/JobHistory.stx')
    expect(jobHistory).toContain('const queueOptions = derived')
    expect(jobHistory).toContain(':options="queueOptions()"')

    const queries = read('storage/framework/defaults/resources/components/Dashboard/Queries/QueryDashboard.stx')
    expect(queries).toContain('break-words font-mono')
    expect(queries).toContain(':options="connectionOptions()"')

    const sourceInventory = read('storage/framework/defaults/resources/components/Dashboard/App/SourceInventory.stx')
    expect(sourceInventory).toContain('max-w-xs break-all font-mono')

    const packages = read('storage/framework/defaults/resources/components/Dashboard/Library/PackagesDashboard.stx')
    expect(packages).toContain('max-w-[240px] break-all font-mono')

    const recordDetail = read('storage/framework/defaults/resources/components/Dashboard/Models/ModelRecordDetail.stx')
    expect(recordDetail).toContain('markImageLoaded')
    expect(recordDetail).toContain('data-record-image')

    const terminal = read('storage/framework/defaults/resources/components/Dashboard/Deployments/LiveTerminalOutput.stx')
    expect(terminal).toContain('variant="bare"')
    expect(terminal).toContain('buttonClass="!p-1.5 !h-7 !w-7 rounded-md text-neutral-300 hover:text-white hover:bg-white/10"')

    const fileManager = read('storage/framework/defaults/resources/components/Dashboard/Content/FileManagerDashboard.stx')
    expect(fileManager).toContain(':show="!loading() && !loadError() && filteredItems().length > 0 && viewMode() === \'list\'"')

    const dns = read('storage/framework/defaults/resources/components/Dashboard/Infrastructure/DnsDashboard.stx')
    expect(dns).toContain('shrink-0 sm:w-44')

    for (const file of [
      'storage/framework/defaults/resources/components/Dashboard/Security/ComplianceDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Security/QuarantineDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Webhooks/WebhooksDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Commerce/CommerceUpsellDetailsDialog.stx',
    ]) {
      const tpl = read(file)
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
      expect(tpl).not.toMatch(/\w+\(\)![,.)\s\]]/)
      expect(tpl).not.toContain('!.')
    }
  })
})
