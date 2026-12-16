import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../..')
const COMP_DIR = join(ROOT, 'storage/framework/defaults/resources/components/Dashboard')

describe('Phase 4b-2 Ops, Realtime, Deployments, Notifications & race-condition guards', () => {
  it('fixes BlogDashboard stray closing div and guards mutations against double submit', () => {
    const blog = readFileSync(join(COMP_DIR, 'Content/BlogDashboard.stx'), 'utf8')
    expect(blog).not.toContain('@endforeach\n      </div>\n      </div>')
    expect(blog).toContain('if (isSaving())')
    expect(blog).toContain('if (!post || isDeleting())')
  })

  it('prevents RealtimeDashboard WebSocket reconnect clobber with generation checks', () => {
    const rt = readFileSync(join(COMP_DIR, 'Realtime/RealtimeDashboard.stx'), 'utf8')
    expect(rt).toContain('let socketGeneration = 0')
    expect(rt).toContain('gen !== socketGeneration')
    expect(rt).toContain('<ErrorBanner')
  })

  it('guards destructive Ops/Deploy/Notification actions with ConfirmDialog, revision checks, and ErrorBanner', () => {
    const recovery = readFileSync(join(COMP_DIR, 'Operations/RecoveryDashboard.stx'), 'utf8')
    expect(recovery).toContain('confirmRetentionOpen')
    expect(recovery).toContain('<ConfirmDialog')
    expect(recovery).toContain('!isLoading() && !loadError() && (data()?.destinations?.length || 0) === 0')

    const incident = readFileSync(join(COMP_DIR, 'Operations/IncidentDashboard.stx'), 'utf8')
    expect(incident).toContain('<ErrorBanner')
    expect(incident).toContain('!loading() && !loadError() && !(data()?.alerts?.length)')
    expect(incident).toContain("mutate('unassign')")
    expect(incident).toContain(":disabled=\"busy() !== ''\"")

    const deployScript = readFileSync(join(COMP_DIR, 'Deployments/DeployScript.stx'), 'utf8')
    expect(deployScript).toContain('scriptRevision')
    expect(deployScript).toContain('<ConfirmDialog')

    for (const rel of ['Notifications/NotificationDeliveries.stx', 'Notifications/NotificationDeliveryHistory.stx']) {
      const src = readFileSync(join(COMP_DIR, rel), 'utf8')
      expect(src).toContain('finally {')
      expect(src).toContain('<ConfirmDialog')
      expect(src).toContain('<ErrorBanner')
    }

    const remoteEl = readFileSync(join(ROOT, 'storage/framework/defaults/functions/remote-terminal-element.ts'), 'utf8')
    expect(remoteEl).toContain("'terminal-error'")
    const remoteConsole = readFileSync(join(COMP_DIR, 'Remote/RemoteConsole.stx'), 'utf8')
    expect(remoteConsole).toContain('@terminal-error="onTerminalError"')
    expect(remoteConsole).toContain("reason === 'disconnected'")
  })

  it('enforces monotonic request-sequence guards across interactive Ops, Content, Billing, and Analytics dashboards', () => {
    const dashboards = [
      'Content/FileManagerDashboard.stx',
      'Content/ContentDashboard.stx',
      'Email/EmailActivityDashboard.stx',
      'Operations/AuditDashboard.stx',
      'Analytics/EventAnalytics.stx',
      'Analytics/SalesAnalytics.stx',
      'Analytics/CampaignAnalytics.stx',
      'Analytics/WebAnalyticsBreakdown.stx',
      'Security/QuarantineDashboard.stx',
      'Webhooks/WebhooksDashboard.stx',
      'Deployments/LiveTerminalOutput.stx',
      'Billing/BillingSettings.stx',
    ]

    for (const rel of dashboards) {
      const source = readFileSync(join(COMP_DIR, rel), 'utf8')
      expect(source).toMatch(/let (?:loadSeq|operatorSeq|endpointsSeq) = 0/)
      expect(source).toMatch(/if \(req !== (?:loadSeq|operatorSeq|endpointsSeq)\)/)
    }
  })
})
