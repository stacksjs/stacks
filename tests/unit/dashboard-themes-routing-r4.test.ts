import { afterEach, describe, expect, it } from 'bun:test'
import { dashboardSource } from './dashboard-source'
import { resolve } from 'node:path'
import { badgeClasses } from '../../storage/framework/defaults/functions/dashboard-badge'
import { buttonVariantClasses } from '../../storage/framework/defaults/functions/dashboard-button'
import { dashboardPageAvailable, unavailableDashboardPages } from '../../storage/framework/defaults/resources/functions/dashboard/page-availability'
import { activeDashboardSection, buildDashboardSectionHubs } from '../../storage/framework/defaults/resources/functions/dashboard/section-navigation'
import { webSidebarMatchPrefixMap } from '../../storage/framework/defaults/resources/functions/dashboard/sidebar'

const ROOT = resolve(import.meta.dir, '../..')

function readSource(relPath: string): string {
  return dashboardSource(resolve(ROOT, relPath), 'utf8')
}

describe('Round 4 Commit 4c: Theme CSS, Contrast, Sidebar Active Matching & View Consistency (#155-#157, #162-#169, #175-#176)', () => {
  const originalDocument = (globalThis as Record<string, unknown>).document

  afterEach(() => {
    ;(globalThis as Record<string, unknown>).document = originalDocument
  })

  it('#155: useScrollLock locks both document.body and [data-stx-scroll="dashboard"] for Arc/Inset themes', async () => {
    const body = { style: { overflow: '' } } as unknown as HTMLElement
    const scroller = { style: { overflow: 'auto' } } as unknown as HTMLElement
    ;(globalThis as Record<string, unknown>).document = {
      body,
      querySelector: (selector: string) => (selector === '[data-stx-scroll="dashboard"]' ? scroller : null),
    }

    const { useScrollLock } = await import('../../storage/framework/core/composables/src/useScrollLock.ts')
    const locked = useScrollLock()
    locked.value = true
    expect(body.style.overflow).toBe('hidden')
    expect(scroller.style.overflow).toBe('hidden')

    locked.value = false
    expect(body.style.overflow).toBe('')
    expect(scroller.style.overflow).toBe('auto')
  })

  it('#156, #165-#169, #175: dashboard-theme.css hardens immersive surfaces/service details, forced-colors, Original focus, --stx-mac-* fallbacks, print, and reduced motion', () => {
    const css = readSource('storage/framework/defaults/styles/dashboard-theme.css')
    // #156: opaque overlay surface & frosted immersive sticky bars
    expect(css).toContain('--dashboard-overlay-surface:')
    expect(css).toContain('background: var(--dashboard-overlay-surface, var(--dashboard-surface))')
    expect(css).toContain('backdrop-filter: blur(14px)')
    // #169: status-keyed service detail & scroll background attachment
    expect(css).toContain('[data-dashboard-service-detail="critical"]')
    expect(css).toContain('[data-dashboard-service-detail="degraded"]')
    expect(css).not.toContain('var(--dashboard-overview-gradient) fixed')
    // #165: forced-colors support
    expect(css).toContain('@media (forced-colors: active)')
    expect(css).toContain('[data-dashboard-toggle-track]')
    // #166: Original theme broad focus-visible
    expect(css).toContain('html[data-dashboard-theme="original"] :is(a, button, input, select, textarea, summary')
    // #167: --stx-mac-* fallbacks
    for (const token of [
      '--stx-mac-font:',
      '--stx-mac-separator:',
      '--stx-mac-well:',
      '--stx-mac-hover:',
      '--stx-mac-focus-ring:',
      '--stx-mac-selection-inactive:',
      '--stx-mac-hairline:',
    ]) {
      expect(css).toContain(token)
    }
    // #168: print dark-mode text & table overflow
    expect(css).toContain('html.dark [data-stx-content] *')
    expect(css).toContain('[data-dashboard-table] table')
    // #175: reduced motion covers modal layer & smooth-scroll
    expect(css).toContain('.dashboard-modal-layer')
    expect(css).toContain('.smooth-scroll')
    // Top bar and mobile bar action controls inherit theme text and hover surface tokens
    expect(css).toContain(':is([data-dashboard-top-bar], [data-dashboard-mobile-bar])')
    expect(css).toContain('[data-dashboard-color-mode-switch]')
    expect(css).toContain('[data-dashboard-top-nav] a')

    const health = readSource('storage/framework/defaults/resources/components/Dashboard/UI/ServiceHealth.stx')
    expect(health).toContain(':data-dashboard-service-detail="service.status"')
  })

  it('#157: ChartCard, MetricCards, and NotFoundDashboard carry data-dashboard-card/ink/muted attributes', () => {
    const chartCard = readSource('storage/framework/defaults/resources/components/Dashboard/UI/ChartCard.stx')
    expect(chartCard).toContain('data-dashboard-card="default"')
    expect(chartCard).toContain('data-dashboard-ink')
    expect(chartCard).toContain('data-dashboard-muted')

    const metricCards = readSource('storage/framework/defaults/resources/components/Dashboard/UI/MetricCards.stx')
    expect(metricCards).toContain('data-dashboard-card="default"')
    expect(metricCards).toContain('data-dashboard-ink')
    expect(metricCards).toContain('data-dashboard-muted')

    const notFound = readSource('storage/framework/defaults/resources/components/Dashboard/NotFoundDashboard.stx')
    expect(notFound).toContain('data-dashboard-card="default"')
    expect(notFound).toContain('data-dashboard-ink')
    expect(notFound).toContain('data-dashboard-muted')
  })

  it('#162: sibling routes under /operations/*, /notifications/*, and /teams/* match sidebar rows and flat section hubs', () => {
    const sections = [
      {
        id: 'app',
        label: 'App',
        items: [
          { id: 'operations', label: 'Operations', icon: 'i-f7-calendar', iconColor: 'blue', href: '/operations/scheduler', matchPrefixes: ['/operations'] },
          { id: 'notifications', label: 'Notifications', icon: 'i-f7-bell', iconColor: 'blue', href: '/notifications/dashboard', matchPrefixes: ['/notifications'] },
        ],
      },
      {
        id: 'data',
        label: 'Data',
        items: [
          { id: 'data-teams', label: 'Teams', icon: 'i-f7-person-3', iconColor: 'blue', href: '/data/teams', matchPrefixes: ['/teams', '/team-invitations'] },
        ],
      },
    ]

    const prefixMap = webSidebarMatchPrefixMap(sections)
    expect(prefixMap['/operations/scheduler']).toEqual(['/operations'])
    expect(prefixMap['/notifications/dashboard']).toEqual(['/notifications'])
    expect(prefixMap['/data/teams']).toEqual(['/teams', '/team-invitations'])

    const hubs = buildDashboardSectionHubs(sections)
    expect(activeDashboardSection(hubs, '/operations/changes')).toBe('app')
    expect(activeDashboardSection(hubs, '/operations/migrations')).toBe('app')
    expect(activeDashboardSection(hubs, '/operations/recovery')).toBe('app')
    expect(activeDashboardSection(hubs, '/operations/audit')).toBe('app')
    expect(activeDashboardSection(hubs, '/notifications/history')).toBe('app')
    expect(activeDashboardSection(hubs, '/notifications/deliveries')).toBe('app')
    expect(activeDashboardSection(hubs, '/teams/42')).toBe('data')
    expect(activeDashboardSection(hubs, '/team-invitations/tok')).toBe('data')

    const defaultLayout = readSource('storage/framework/defaults/views/dashboard/layouts/default.stx')
    expect(defaultLayout).toContain('sidebarMatchPrefixes')
  })

  it('#163: disabling dashboard.sections.data.teams excludes /data/teams, /teams/[id], and /team-invitations/[token]', () => {
    const excluded = unavailableDashboardPages({
      sections: {
        library: true,
        content: true,
        commerce: true,
        marketing: true,
        analytics: true,
        management: true,
        utilities: true,
        ci: true,
        data: { dashboard: true, activity: true, users: true, teams: false, subscribers: true, allModels: true },
      },
    })
    expect(dashboardPageAvailable('/data/teams', excluded)).toBe(false)
    expect(dashboardPageAvailable('/teams/42', excluded)).toBe(false)
    expect(dashboardPageAvailable('/team-invitations/abc', excluded)).toBe(false)
    expect(dashboardPageAvailable('/data/users', excluded)).toBe(true)
  })

  it('#164: Button and Badge light-mode variants use WCAG AA darker foreground/background shades', () => {
    expect(buttonVariantClasses.danger).toContain('from-red-600 to-red-700')
    expect(buttonVariantClasses.success).toContain('from-green-700 to-green-800')
    expect(buttonVariantClasses.warning).toContain('from-amber-700 to-amber-800')

    expect(badgeClasses('primary')).toContain('text-blue-700')
    expect(badgeClasses('success')).toContain('text-green-800')
    expect(badgeClasses('warning')).toContain('text-amber-800')
    expect(badgeClasses('danger')).toContain('text-red-700')
    expect(badgeClasses('info')).toContain('text-cyan-800')
  })

  it('#175 & #176: settings 404 guard, settings dark favicon, DashboardHome ErrorBanner spacing, DropdownNavigation Escape focus, and stx.config vibrancy', () => {
    const configSection = readSource('storage/framework/defaults/views/dashboard/settings/config/[section].stx')
    expect(configSection).toContain('typeof setResponseStatus === \'function\'')

    const settingsLayout = readSource('storage/framework/defaults/views/dashboard/layouts/settings.stx')
    expect(settingsLayout).toContain('favicon-dark.svg')

    const home = readSource('storage/framework/defaults/resources/components/Dashboard/Home/DashboardHome.stx')
    expect(home).toContain('<div :if="dashboard.error.value" class="mb-4">')

    const dropdownNav = readSource('storage/framework/defaults/resources/components/Dashboard/Elements/DropdownNavigation.stx')
    expect(dropdownNav).toContain('triggerButton.current?.focus()')

    const stxConfig = readSource('storage/framework/defaults/views/dashboard/stx.config.ts')
    expect(stxConfig).not.toContain('fonts.bunny.net')
    expect(stxConfig).not.toContain('bg-white dark:bg-neutral-950')
  })
})
