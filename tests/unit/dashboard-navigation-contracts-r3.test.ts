import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { dashboardPageAvailable, unavailableDashboardPages } from '../../storage/framework/defaults/resources/functions/dashboard/page-availability'
import { getDashboardSectionLanding } from '../../storage/framework/defaults/resources/functions/dashboard/section-landing'
import { resolveDashboardToggles } from '../../storage/framework/defaults/resources/functions/dashboard/toggles'

const ROOT = join(import.meta.dir, '../..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

describe('Phase 5a: page availability, section landings, Spotlight, and cross-section links', () => {
  it('aligns /webhooks ownership to app and enforces modelRequirements for webhooks, jobs, queue, and team-invitations', () => {
    const managementOff = resolveDashboardToggles({ sections: { management: { enabled: false } } }, () => true)
    const excludedWhenMgmtOff = unavailableDashboardPages({ sections: managementOff })
    expect(dashboardPageAvailable('/webhooks', excludedWhenMgmtOff)).toBe(true)

    const minimalModels = unavailableDashboardPages({ schemaModels: ['User'] })
    expect(dashboardPageAvailable('/webhooks', minimalModels)).toBe(false)
    expect(dashboardPageAvailable('/jobs', minimalModels)).toBe(false)
    expect(dashboardPageAvailable('/queue', minimalModels)).toBe(false)
    expect(dashboardPageAvailable('/team-invitations', minimalModels)).toBe(false)

    const withModels = unavailableDashboardPages({
      schemaModels: ['User', 'OutboundWebhookEndpoint', 'Job', 'Team', 'TeamInvitation'],
    })
    expect(dashboardPageAvailable('/webhooks', withModels)).toBe(true)
    expect(dashboardPageAvailable('/jobs', withModels)).toBe(true)
    expect(dashboardPageAvailable('/queue', withModels)).toBe(true)
    expect(dashboardPageAvailable('/team-invitations', withModels)).toBe(true)
  })

  it('section-landing categorizes /webhooks and /security/quarantine and drops dead /settings/* utility cards', () => {
    const src = read('storage/framework/defaults/resources/functions/dashboard/section-landing.ts')
    expect(src).toContain("'/webhooks'")
    expect(src).toContain("'/security/quarantine'")
    expect(src).not.toContain("'/settings/appearance'")
    expect(src).not.toContain("'/settings/environment'")
    expect(src).not.toContain("'/settings/mail'")

    const utilitiesLanding = getDashboardSectionLanding({
      id: 'utilities',
      title: 'Utilities',
      href: '/sections/utilities',
      icon: 'settings',
      destinations: [
        { id: 'settings', title: 'Settings', href: '/settings', icon: 'settings' },
        { id: 'access-tokens', title: 'Access tokens', href: '/access-tokens', icon: 'key' },
        { id: 'buddy', title: 'Buddy', href: '/buddy', icon: 'terminal' },
      ],
    }, ['admin'], true)
    expect(utilitiesLanding.primary?.href).toBe('/settings')
    expect(utilitiesLanding.featured.map(c => c.href)).toEqual(['/access-tokens', '/buddy'])
  })

  it('GlobalSearch filters spotlight entries via dashboardPageVisibility and scopes optionId by group type', () => {
    const src = read('storage/framework/defaults/resources/components/Dashboard/GlobalSearch.stx')
    expect(src).toContain('dashboardPageVisibility')
    expect(src).toContain('availableSpotlightPaths')
    expect(src).toContain('optionId(group.type, item)')
    expect(src).toContain(":key=\"group.type + ':' + item.id\"")
    expect(src).not.toContain('window.')
    expect(src).not.toContain('document.')
  })

  it('guards cross-section links in AccountMenu, Mailboxes, InboxSettings, and CampaignAnalytics', () => {
    const accountMenu = read('storage/framework/defaults/resources/components/Dashboard/DashboardAccountMenu.stx')
    expect(accountMenu).toContain('width="md"')
    expect(accountMenu).toContain("dashboardLinkAvailable('/access-tokens')")
    expect(accountMenu).toContain("dashboardLinkAvailable('/settings') ? '/settings' : '/settings/account'")
    expect(accountMenu).toContain('openDashboardSettings(settingsHref)')
    expect(accountMenu).toContain("pushToast('error', 'Could not sign out'")
    expect(accountMenu).not.toContain('width="w-60"')

    for (const file of [
      'storage/framework/defaults/resources/components/Dashboard/Infrastructure/MailboxesDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Infrastructure/MailboxDetailsDialog.stx',
    ]) {
      const src = read(file)
      expect(src).toContain("dashboardLinkAvailable('/inbox/activity')")
      expect(src).toContain("dashboardLinkAvailable('/inbox')")
    }

    const inboxSettings = read('storage/framework/defaults/resources/components/Dashboard/Email/InboxSettingsDashboard.stx')
    expect(inboxSettings).toContain("dashboardPageVisibility()('/inbox')")
    expect(inboxSettings).toContain("inboxAvailable ? `/inbox?folder=${encodeURIComponent(folder)}` : '/inbox/captured'")
    expect(inboxSettings).toContain("inboxAvailable ? '/inbox?compose=true' : '/inbox/captured'")

    const campaignAnalytics = read('storage/framework/defaults/resources/components/Dashboard/Analytics/CampaignAnalytics.stx')
    expect(campaignAnalytics).toContain("dashboardLinkAvailable('/marketing/campaigns')")
  })

  it('GitHubIssuesDashboard surfaces truncated notice and resets status filter to all', () => {
    const src = read('storage/framework/defaults/resources/components/Dashboard/Projects/GitHubIssuesDashboard.stx')
    expect(src).toContain('truncated?: boolean')
    expect(src).toContain(':if="snapshot()?.truncated"')
    expect(src).toContain("status.set('all')")
    expect(src).toContain("status() !== 'all'")
    expect(src).not.toContain("status.set('open')")
  })

  it('useInbox delegates to /api/dashboard/email/captured via captured-mail.ts', () => {
    const src = read('storage/framework/defaults/functions/inbox.ts')
    expect(src).toContain('fetchCapturedMail()')
    expect(src).toContain('fetchCapturedMailMessage(id)')
    expect(src).not.toContain("get<")
  })
})
