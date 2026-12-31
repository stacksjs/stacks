import { describe, expect, it } from 'bun:test'
import { dashboardSource } from './dashboard-source'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '../..')

function readComponent(relPath: string): string {
  return dashboardSource(join(ROOT, 'storage/framework/defaults/resources/components/Dashboard', relPath), 'utf8')
}

describe('Phase 6b: Operator CopyButton sweep & media preview', () => {
  it('adds CopyButton across Deployments, LiveTerminalOutput, RemoteConsole, DNS, Servers, Notifications, Media, Changes, and Audit', () => {
    expect(readComponent('Deployments/DeploymentDetail.stx')).toContain('ariaLabel="Copy commit SHA"')
    expect(readComponent('Deployments/DeploymentDetail.stx')).toContain('ariaLabel="Copy deployment URL"')
    expect(readComponent('Deployments/LiveTerminalOutput.stx')).toContain('ariaLabel="Copy deployment output"')
    expect(readComponent('Deployments/LiveTerminalOutput.stx')).toContain('ariaLabel="Copy deployment log path"')
    expect(readComponent('Remote/RemoteConsole.stx')).toContain('Copy SSH target')
    expect(readComponent('Remote/RemoteConsole.stx')).toContain('ariaLabel="Copy command stdout"')
    expect(readComponent('Remote/RemoteConsole.stx')).toContain('ariaLabel="Copy command stderr"')
    expect(readComponent('Infrastructure/DnsRecordDialog.stx')).toContain('ariaLabel="Copy DNS record value"')
    expect(readComponent('Infrastructure/ServerDetailsDashboard.stx')).toContain('ariaLabel="Copy public IPv4"')
    expect(readComponent('Infrastructure/ServerDetailsDashboard.stx')).toContain('ariaLabel="Copy public IPv6"')
    expect(readComponent('Notifications/NotificationDeliveryDialog.stx')).toContain('ariaLabel="Copy metadata JSON"')
    expect(readComponent('Operations/ChangeDashboard.stx')).toContain('ariaLabel="Copy release SHA"')
    expect(readComponent('Operations/AuditDashboard.stx')).toContain('ariaLabel="Copy operation ID"')

    const media = readComponent('FileViewer/MediaInfoPanel.stx')
    expect(media).toContain('currentItem().preview || currentItem().thumbnail || currentItem().url')
    expect(media).toContain('ariaLabel="Copy file path"')
    expect(media).toContain('ariaLabel="Copy file URL"')
  })
})

describe('Phase 6b: Operator & Feature Dashboard polish', () => {
  it('BuddyAssistant supports Cmd/Ctrl+Enter, auto-scroll, role="log", and reduced-motion spinner', () => {
    const buddy = readComponent('Buddy/BuddyAssistant.stx')
    expect(buddy).toContain("event.key === 'Enter'")
    expect(buddy).toContain('role="log" aria-live="polite"')
    expect(buddy).toContain('el.scrollTop = el.scrollHeight')
    expect(buddy).toContain('motion-safe:animate-spin')
    expect(buddy).toContain('Enter at least 3 characters to send.')
  })

  it('DashboardHome, GitHubIssues, CI, DNS, EmailBodyPreview, NotFound, Delivery, and PrintLogs are hardened', () => {
    const home = readComponent('Home/DashboardHome.stx')
    expect(home).toContain('<ErrorBanner :message="dashboard.error.value')
    expect(home).toContain('dashboard.isLoading.value && services().length === 0')

    const issues = readComponent('Projects/GitHubIssuesDashboard.stx')
    expect(issues).toContain('function formatUpdatedAt(')
    expect(issues).toContain('if (page() > maxPage)')
    expect(issues).toContain('Clear filters')

    const ci = readComponent('Ci/CiDashboard.stx')
    expect(ci).toContain('minmax(min(340px, 100%), 1fr)')
    // A repository's runs open from the keyboard. The card was a
    // `role="button"` around the repository's links, a control inside a
    // control; the card is now an article and a button of its own opens them.
    expect(ci).not.toContain('role="button"')
    expect(ci).toMatch(/<article\s+:for="repo in repos"/)
    // A real button, the element or the dashboard's own component, with a
    // name that says which repository's runs it opens.
    const opener = ci.match(/<[Bb]utton\b[^>]*@click="ci\.openDrilldown\(repo\)"[^>]*>/)
    expect(opener).not.toBeNull()
    expect(opener![0]).toMatch(/:(?:aria-label|ariaLabel)="'Inspect CI runs for ' \+ repo\.name"/)
    expect(ci.match(/@click="ci\.openDrilldown\(repo\)"/g)?.length).toBe(1)
    expect(ci).toContain('motion-safe:animate-spin')

    const dns = readComponent('Infrastructure/DnsDashboard.stx')
    expect(dns).toContain("sortKey: 'ttl'")

    const preview = readComponent('Email/EmailBodyPreview.stx')
    expect(preview).toContain('withoutComments')

    const notFound = readComponent('NotFoundDashboard.stx')
    expect(notFound).toContain('goBack()')
    expect(notFound).toContain('openGlobalSearch()')

    const delivery = readComponent('Commerce/Delivery/DeliveryOverviewDashboard.stx')
    expect(delivery).toContain("zone.countries === 1 ? 'country' : 'countries'")

    const printLogs = readComponent('Commerce/PrintLogsDashboard.stx')
    expect(printLogs).toContain(':disabled="loading() || page() <= 1"')
    expect(printLogs).toContain('<ErrorBanner :message="loadError()"')
  })

  it('Library & Releases dashboards remove double borders, wire page-reset-key, and avoid loading 0 flashes', () => {
    for (const rel of [
      'Library/ComponentsDashboard.stx',
      'Library/FunctionsDashboard.stx',
      'Library/PackagesDashboard.stx',
      'Releases/ReleaseDashboard.stx',
    ]) {
      const src = readComponent(rel)
      expect(src).toContain(':framed="false"')
      expect(src).toContain('<ErrorBanner')
    }

    expect(readComponent('Library/ComponentsDashboard.stx')).toContain(':page-reset-key="selectedCategory()"')
    expect(readComponent('Library/DependenciesDashboard.stx')).toContain(":page-reset-key=\"dataset() + ':' + scope()\"")
    expect(readComponent('Library/PackagesDashboard.stx')).toContain(':page-reset-key="visibility()"')
    expect(readComponent('Releases/ReleaseDashboard.stx')).toContain(":page-reset-key=\"status() + ':' + search()\"")
  })

  it('GlobalSearch and ProjectSwitcher use motion-safe:animate-spin', () => {
    expect(readComponent('GlobalSearch.stx')).toContain('motion-safe:animate-spin')
    expect(readComponent('ProjectSwitcher.stx')).toContain('motion-safe:animate-spin')
  })
})
