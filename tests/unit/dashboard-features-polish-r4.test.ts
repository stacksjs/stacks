import { describe, expect, it } from 'bun:test'
import { readdirSync } from 'node:fs'
import { dashboardSource } from './dashboard-source'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '../..')
const COMP = join(ROOT, 'storage/framework/defaults/resources/components/Dashboard')

function read(rel: string): string {
  return dashboardSource(join(COMP, rel), 'utf8')
}

describe('Round 4 Feature Dashboards Polish (#142-#145)', () => {
  it('#142 WCAG AA contrast across 14 audited feature dashboards', () => {
    const contrastFiles = [
      'Infrastructure/LogsDashboard.stx',
      'Infrastructure/CloudDashboard.stx',
      'Infrastructure/DnsDashboard.stx',
      'Infrastructure/MailboxesDashboard.stx',
      'Infrastructure/ServersDashboard.stx',
      'Infrastructure/ServerlessDashboard.stx',
      'Operations/OperationHistory.stx',
      'Operations/RecoveryJobList.stx',
      'Operations/AuditDashboard.stx',
      'Deployments/LiveTerminalOutput.stx',
      'Management/PermissionsDashboard.stx',
      'Management/AssignmentDrawer.stx',
      'Ci/CiDashboard.stx',
      'Ci/CiRunHistoryDrawer.stx',
    ]

    for (const rel of contrastFiles) {
      const src = read(rel)
      expect(src).not.toContain('dark:text-neutral-500')

      for (const line of src.split('\n')) {
        if (line.includes('text-zinc-500') && !line.includes('i-hugeicons-'))
          expect(line).toContain('dark:text-zinc-')
      }
    }

    expect(read('Deployments/LiveTerminalOutput.stx')).not.toContain('text-neutral-500')
    expect(read('Operations/AuditDashboard.stx')).toContain(`<span :if="!entry.actorId" class="text-neutral-600 dark:text-neutral-400">{{ entry.source === 'security' ? 'Not signed in' : 'System' }}</span>`)
    expect(read('Infrastructure/ServerlessDashboard.stx')).toMatch(/<div>\s*<dt class="text-neutral-500 text-xs dark:text-neutral-400">Mode<\/dt>/)
  })

  it('#143 ARIA current page, progressbar, sparkline img, and tablist/tabpanel keyboard semantics', () => {
    const opsNav = read('Operations/OperationsNavigation.stx')
    expect(opsNav).toContain(":aria-current=\"active() === 'changes' ? 'page' : undefined\"")
    expect(opsNav).toContain(":aria-current=\"active() === 'audit' ? 'page' : undefined\"")

    const notifNav = read('Notifications/NotificationNavigation.stx')
    expect(notifNav).toContain(":aria-current=\"active() === 'overview' ? 'page' : undefined\"")
    expect(notifNav).toContain(":aria-current=\"active() === 'history' ? 'page' : undefined\"")

    const resourceCard = read('Infrastructure/InsightResourceCard.stx')
    expect(resourceCard).toContain('role="progressbar"')
    expect(resourceCard).toContain('aria-valuemin="0"')
    expect(resourceCard).toContain('aria-valuemax="100"')
    expect(resourceCard).toContain(':aria-valuenow="boundedPercent()"')
    expect(resourceCard).toContain(':aria-label="label()"')

    const ciSrc = read('Ci/CiDashboard.stx')
    expect(ciSrc).toContain('role="img"')
    expect(ciSrc).toContain(":aria-label=\"'Queue depth over the last hour for ' + activeTab()\"")
    expect(ciSrc).toContain('handleOrgTabKeydown')

    const auditSrc = read('Operations/AuditDashboard.stx')
    expect(auditSrc).toContain('handleAuditTabKeydown')
    expect(auditSrc).toContain('role="tabpanel"')
    expect(auditSrc).toContain('aria-controls="audit-panel-operator"')
    expect(auditSrc).toContain('aria-controls="audit-panel-application"')
  })

  it('#144 decorative icon elements carry aria-hidden="true" and LogsDashboard uses motion-safe:animate-spin', () => {
    const allFiles = readdirSync(COMP, { recursive: true })
      .map(String)
      .filter(path => path.endsWith('.stx'))

    const missing: string[] = []

    for (const rel of allFiles) {
      const src = read(rel)
      const parts = src.split(/(<script\b[^>]*>[\s\S]*?<\/script>)/g)

      for (const part of parts) {
        if (part.startsWith('<script'))
          continue

        for (const match of part.matchAll(/<(span|div|i)\b([^>]*\bi-(?:hugeicons|f7)-[a-z0-9-]+[^>]*)><\/\1>/g)) {
          const attrs = match[2]
          if (!/\baria-hidden\b|\baria-label\b|\brole=|\btitle=|\b@click\b/.test(attrs))
            missing.push(`${rel}: ${match[0]}`)
        }
      }
    }

    expect(missing).toEqual([])

    const logsSrc = read('Infrastructure/LogsDashboard.stx')
    expect(logsSrc).toContain('motion-safe:animate-spin')
  })

  it('#145 skeleton column counts, locale-aware date, conditional metadata copy, scaffold busy guard, and SettingsDashboard error spacing', () => {
    expect(read('Infrastructure/LogsDashboard.stx')).toContain(':columns="6"')
    expect(read('Management/PermissionsDashboard.stx')).toContain(":columns=\"activeTab() === 'users' ? 3 : 5\"")
    expect(read('Queries/QueryDashboard.stx')).toContain(':columns="6"')

    const notifDialog = read('Notifications/NotificationDeliveryDialog.stx')
    expect(notifDialog).not.toContain("Intl.DateTimeFormat('en-US'")
    expect(notifDialog).toContain('Intl.DateTimeFormat(undefined')
    expect(notifDialog).toContain('function hasMetadata()')
    expect(notifDialog).toContain(':if="hasMetadata()"')

    const scaffold = read('Library/SourceScaffoldDialog.stx')
    expect(scaffold).toContain('if (busy() || !valid())')
    expect(scaffold).toContain(':disabled="busy()"')
    expect(scaffold).toContain(':disabled="busy() || !valid()"')

    const settings = read('Settings/SettingsDashboard.stx')
    expect(settings).toContain('flex flex-wrap gap-3 items-center justify-between my-1 px-4 py-3')
  })
})
