import { describe, expect, it } from 'bun:test'
import { dashboardSource } from './dashboard-source'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '../..')
const read = (rel: string) => dashboardSource(join(ROOT, rel), 'utf8')

describe('Phase 5b: UI primitives, Chrome accessibility, mobile layouts, and theme CSS', () => {
  it('UI primitives handle none padding/spacing, nested card keys, toggle ARIA, mixed checkboxes, and clamped pagination', () => {
    const pageLayout = read('storage/framework/defaults/resources/components/Dashboard/UI/PageLayout.stx')
    expect(pageLayout).toContain('paddingClasses[padding] ?? paddingClasses.md')
    expect(pageLayout).toContain('spacingClasses[spacing] ?? spacingClasses.md')

    const card = read('storage/framework/defaults/resources/components/Dashboard/UI/Card.stx')
    expect(card).toContain('event.target !== event.currentTarget')
    expect(card).toContain('focus-visible:ring-2')

    const button = read('storage/framework/defaults/resources/components/Dashboard/UI/Button.stx')
    expect(button).toContain('ariaHasPopup?: string')
    expect(button).toContain('ariaExpanded?: string')
    expect(button.match(/:aria-haspopup="liveAriaHasPopup\(\) \|\| undefined"/g)?.length).toBe(2)
    expect(button.match(/:aria-expanded="liveAriaExpanded\(\) \|\| undefined"/g)?.length).toBe(2)

    const checkbox = read('storage/framework/defaults/resources/components/Dashboard/UI/Checkbox.stx')
    expect(checkbox).toContain('input.indeterminate = Boolean(liveIndeterminate())')
    expect(checkbox).toContain(":aria-checked=\"liveIndeterminate() ? 'mixed' : undefined\"")

    const emptyState = read('storage/framework/defaults/resources/components/Dashboard/UI/EmptyState.stx')
    expect(emptyState).toContain('<h3 :if="title()"')
    expect(emptyState.match(/aria-hidden="true"/g)?.length).toBeGreaterThanOrEqual(2)

    const pagination = read('storage/framework/defaults/resources/components/Dashboard/UI/Pagination.stx')
    expect(pagination).toContain('Math.min(Math.max(1, currentPage()), totalPages())')
    expect(pagination).toContain('focus-visible:ring-2')
    expect(pagination).toContain('dark:text-neutral-400">...</span>')

    const avatar = read('storage/framework/defaults/resources/components/Dashboard/UI/Avatar.stx')
    expect(avatar).toContain('role="img" :aria-label="avatarDescription()"')
    expect(avatar).toContain('aria-hidden="true" :text="avatarFallback()"')

    const dropdown = read('storage/framework/defaults/resources/components/Dashboard/UI/Dropdown.stx')
    expect(dropdown).toContain("triggerEl.setAttribute('aria-haspopup', 'menu')")
    expect(dropdown).toContain("triggerEl.setAttribute('aria-expanded', String(isOpen()))")
    expect(dropdown).not.toContain('aria-haspopup="menu"')

    expect(read('storage/framework/defaults/resources/components/Dashboard/UI/Input.stx')).toContain('<div aria-hidden="true" class="flex absolute inset-y-0 left-0')
    expect(read('storage/framework/defaults/resources/components/Dashboard/UI/PageHeader.stx')).toContain('<p :if="description()"')
    expect(read('storage/framework/defaults/resources/components/Dashboard/UI/MetricCards.stx')).toContain('dark:text-neutral-400">{{ item.detail }}</p>')

    const serviceHealth = read('storage/framework/defaults/resources/components/Dashboard/UI/ServiceHealth.stx')
    expect(serviceHealth).toContain('hasCritical')
    expect(serviceHealth).toContain(":variant=\"hasCritical() ? 'danger' : 'warning'\"")
    expect(serviceHealth).toContain('detailClass(service.status)')

    const activityTable = read('storage/framework/defaults/resources/components/Dashboard/UI/ActivityTable.stx')
    expect(activityTable).toContain("@import('../Skeleton/SkeletonList')")
    expect(activityTable).toContain(':key="activity.id"')
    expect(activityTable).toContain('<span class="sr-only">{{ activity.status }}</span>')

    const table = read('storage/framework/defaults/resources/components/Dashboard/UI/Table.stx')
    expect(table).toContain('class="overflow-visible relative bg-white dark:bg-neutral-900"')
    expect(table).toContain('overflow-x-auto overflow-y-auto max-h-[70vh]')
  })

  it('Chrome components guard focus restoration, prop-driven impersonation dismissal, and focus-visible rings', () => {
    const mobile = read('storage/framework/defaults/resources/components/Dashboard/MobileSidebar.stx')
    expect(mobile).toContain('function closeSidebar(restoreFocus = true): void')
    expect(mobile).toContain('closeSidebar(false)')
    expect(mobile.match(/focus-visible:ring-2/g)?.length).toBeGreaterThanOrEqual(2)

    const banner = read('storage/framework/defaults/resources/components/Dashboard/ImpersonationBanner.stx')
    expect(banner).toContain('const ended = state(false)')
    expect(banner).toContain("defineEmits(['ended'])")
    expect(banner).toContain('if (ended())\n    return null')
    expect(banner).toContain("emit('ended')")

    expect(read('storage/framework/defaults/resources/components/Dashboard/DashboardColorModeSwitch.stx')).toContain('focus-visible:ring-2')
    expect(read('storage/framework/defaults/resources/components/Dashboard/Projects/DashboardGitHubIssuesLink.stx')).toContain('focus-visible:ring-2')

    const quickLinks = read('storage/framework/defaults/resources/components/Dashboard/UI/QuickLinks.stx')
    expect(quickLinks).toContain('(opens in a new tab)')
    expect(quickLinks.match(/focus-visible:ring-2/g)?.length).toBeGreaterThanOrEqual(2)

    const navCards = read('storage/framework/defaults/resources/components/Dashboard/UI/DashboardNavigationCards.stx')
    expect(navCards).toContain(':key="card.href"')
    expect(navCards).toContain('focus-visible:ring-2')
  })

  it('Email settings, activity, and captured mail use responsive flex-col md:flex-row layouts', () => {
    const inboxSettings = read('storage/framework/defaults/resources/components/Dashboard/Email/InboxSettingsDashboard.stx')
    expect(inboxSettings).toContain('flex flex-col md:flex-row min-h-[calc(100vh-8rem)]')
    expect(inboxSettings).toContain('flex overflow-hidden flex-1 flex-col md:flex-row')

    expect(read('storage/framework/defaults/resources/components/Dashboard/Email/EmailSettingsNavigation.stx')).toContain('w-full md:w-64')
    expect(read('storage/framework/defaults/resources/components/Dashboard/Email/EmailActivityDashboard.stx')).toContain('flex flex-col md:flex-row min-h-[calc(100vh-8rem)]')
    expect(read('storage/framework/defaults/resources/components/Dashboard/Email/CapturedMailDashboard.stx')).toContain('flex flex-col md:flex-row min-h-[calc(100vh-10rem)]')
  })

  it('dashboard-theme.css fixes settings outlet specificity, removes duplicate 420px media query, and improves immersive contrast', () => {
    const css = read('storage/framework/defaults/styles/dashboard-theme.css')
    expect(css).toContain('[data-stx-content][data-dashboard-content]:not([data-dashboard-settings-content])')
    expect(css).not.toMatch(/@media \(max-width: 420px\) \{\s*\.dashboard-config-field/)
    expect(css).toContain('[data-dashboard-badge="danger"]')
    expect(css).toContain('[data-dashboard-badge="info"]')
    expect(css).toContain('[data-dashboard-activity-type]')
    expect(css).toContain('[data-dashboard-service-detail]')
    expect(css).toContain('[data-dashboard-top-bar] [data-dashboard-button="secondary"]')
  })
})
