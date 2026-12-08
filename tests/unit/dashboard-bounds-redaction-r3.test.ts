import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sanitizeNotificationBodyPreview } from '../../storage/framework/defaults/app/Actions/Dashboard/Notifications/NotificationDeliveryIndexAction'
import { billingReadFailures } from '../../storage/framework/defaults/app/Actions/Dashboard/Settings/BillingShowAction'

const ROOT = join(import.meta.dir, '../..')

function readFile(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8')
}

describe('Phase 2c: Kanban bounds, 500 redaction, feedback token-first, config caps, and no-store', () => {
  it('sanitizes OTP codes and token query strings in notification body previews', () => {
    const resetLink = 'Click https://app.example.com/reset?token=secret123&next=/home'
    expect(sanitizeNotificationBodyPreview(resetLink)).toBe('Click https://app.example.com/reset?token=[REDACTED]&next=/home')

    const otpMsg = 'Your verification code is 482910. Expires in 5 minutes.'
    expect(sanitizeNotificationBodyPreview(otpMsg)).toBe('Your verification code is [REDACTED]. Expires in 5 minutes.')

    const longBody = 'a'.repeat(600)
    expect(sanitizeNotificationBodyPreview(longBody).length).toBe(503)
  })

  it('redacts sensitive internal details from billingReadFailures while keeping safe provider notes', () => {
    const safe = billingReadFailures([
      { label: 'Payment methods', result: { status: 'rejected', reason: new Error('Stripe is not configured') } },
    ])
    expect(safe).toEqual(['Payment methods: Stripe is not configured'])

    const sensitive = billingReadFailures([
      { label: 'Active plan', result: { status: 'rejected', reason: new Error('Invalid API Key provided: sk_live_abc123') } },
    ])
    expect(sensitive).toEqual(['Active plan: Provider unavailable'])
  })

  it('verifies Kanban safe-integer/array bounds, feedback token-first check, config caps, and no-store', () => {
    for (const rel of [
      'storage/framework/defaults/app/Actions/Dashboard/Kanban/BoardsReorderAction.ts',
      'storage/framework/defaults/app/Actions/Dashboard/Kanban/ColumnsReorderAction.ts',
      'storage/framework/defaults/app/Actions/Dashboard/Kanban/CardLabelsSyncAction.ts',
      'storage/framework/defaults/app/Actions/Dashboard/Kanban/CardAssigneesSyncAction.ts',
      'storage/framework/defaults/app/Actions/Dashboard/Kanban/CardShowAction.ts',
    ]) {
      const src = readFile(rel)
      expect(src).toContain('Number.isSafeInteger')
      expect(src).not.toContain('Number.isFinite')
    }

    const feedback = readFile('storage/framework/defaults/app/Actions/Dashboard/Feedback/FeedbackStoreAction.ts')
    expect(feedback.indexOf('authorizeFeedbackToken(token)')).toBeLessThan(feedback.indexOf('screenshot.bytes()'))

    const configSrc = readFile('storage/framework/core/actions/src/dev/dashboard-config.ts')
    expect(configSrc).toContain('MAX_CONFIG_SOURCE_BYTES')
    expect(configSrc).toContain('MAX_CONFIG_UPDATES')
    expect(configSrc).toContain('dnsSettingsCache')

    const routes = readFile('storage/framework/defaults/routes/dashboard-api.ts')
    expect(routes).toContain("route.get('/auth/me', 'Actions/Dashboard/Auth/MeAction').cache({ private: true, noStore: true })")

    const notifIndex = readFile('storage/framework/defaults/app/Actions/Dashboard/Notifications/NotificationDeliveryIndexAction.ts')
    expect(notifIndex).toContain('requireDashboardAdmin')
    expect(notifIndex).toContain("'Cache-Control': 'private, no-store'")

    const notifRetry = readFile('storage/framework/defaults/app/Actions/Dashboard/Notifications/NotificationDeliveryRetryAction.ts')
    expect(notifRetry).toContain('requireDashboardAdmin')
  })
})
