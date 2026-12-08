import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { buildSalesAnalytics } from '../../storage/framework/defaults/app/Actions/Dashboard/Analytics/sales-analytics'
import { normalizeStringList } from '../../storage/framework/defaults/app/Actions/Dashboard/Email/mail-preference'
import { recoveryCampaignWriteData } from '../../storage/framework/defaults/app/Actions/Dashboard/Marketing/abandoned-cart-records'
import { validateCampaignDelivery } from '../../storage/framework/defaults/app/Actions/Dashboard/Marketing/campaign-delivery'
import { validateCampaignWriteData } from '../../storage/framework/defaults/app/Actions/Dashboard/Marketing/campaign-records'
import { positiveNumber } from '../../storage/framework/defaults/app/Actions/Dashboard/Operations/recovery-input'

const ROOT = resolve(import.meta.dir, '../..')
const read = (rel: string): string => readFileSync(resolve(ROOT, rel), 'utf8')

describe('Round 4 Phase 2d: SQL dialects, sales analytics, marketing recovery, teams & resilience', () => {
  it('uses sqlDateTime, ESCAPE !, dialect asText, and search cap (#53, #54, #55, #72)', () => {
    expect(read('storage/framework/defaults/app/Actions/Dashboard/Analytics/EventAnalyticsAction.ts')).toContain('sqlDateTime(')
    const meta = read('storage/framework/defaults/app/Actions/Dashboard/Content/file-metadata-store.ts')
    // The pattern rides inside the one raw fragment a db builder's whereRaw
    // accepts; a `?` with a separate binding is refused at runtime.
    expect(meta).toContain("whereRaw(raw`path LIKE ${`${escapeLike(prefix)}/%`} ESCAPE '!'`)")
    expect(meta).toContain('i += 500')
    const jobs = read('storage/framework/defaults/app/Actions/Dashboard/Jobs/job-list.ts')
    expect(jobs).toContain("asText('queue', dialect)")
    expect(jobs).not.toContain('CAST(queue AS TEXT)')
    expect(read('storage/framework/defaults/app/Actions/Dashboard/Infrastructure/LogIndexAction.ts')).toContain(".slice(0, 200)")
  })

  it('allows abandoned-cart recovery campaigns to be sent, scheduled, and edited (#56, #73)', () => {
    const recovery = recoveryCampaignWriteData({
      name: 'Recover Carts',
      subject: 'You left items behind',
      idleHours: Number.POSITIVE_INFINITY,
      minimumValue: Number.POSITIVE_INFINITY,
    })
    expect(recovery.segment_definition).toContain('abandoned_cart')
    expect(recovery.email_list_id).toBeNull()

    expect(validateCampaignDelivery({
      type: 'email',
      status: 'draft',
      email_list_id: null,
      segment_definition: recovery.segment_definition,
      subject: 'You left items behind',
      template: 'abandoned-cart',
    }, 'send', 0, 'inactive')).toBe('')

    expect(validateCampaignWriteData({
      name: 'Recover Carts',
      description: '',
      type: 'email',
      status: 'draft',
      subject: 'You left items behind',
      template: 'abandoned-cart',
      text: null,
      from_name: null,
      from_address: null,
      email_list_id: null,
      scheduled_at: null,
      budget: null,
      spent: 0,
      currency: 'USD',
      start_date: null,
      end_date: null,
      segment_definition: recovery.segment_definition,
    })).toBe('')

    const update = read('storage/framework/defaults/app/Actions/Dashboard/Marketing/CampaignUpdateAction.ts')
    expect(update).toContain('const mergedInput = { ...existingInput, ...incoming }')
    expect(read('storage/framework/defaults/app/Actions/Dashboard/Marketing/CampaignDestroyAction.ts')).toContain('transaction(')
    expect(read('storage/framework/defaults/app/Actions/Dashboard/Marketing/ListDestroyAction.ts')).toContain('transaction(')
  })

  it('excludes failed/pending payments and cancelled orders from sales analytics rollups (#57)', () => {
    const now = new Date('2026-06-15T12:00:00Z')
    const analytics = buildSalesAnalytics(
      [
        { id: '1', status: 'completed', totalAmount: 5000, currency: 'USD', createdAt: '2026-06-15T10:00:00Z' },
        { id: '2', status: 'cancelled', totalAmount: 9000, currency: 'USD', createdAt: '2026-06-15T11:00:00Z' },
      ],
      [
        { id: 'p1', method: 'card', status: 'completed', amount: 5000, refundAmount: 0, currency: 'USD', createdAt: '2026-06-15T10:00:00Z' },
        { id: 'p2', method: 'card', status: 'failed', amount: 9000, refundAmount: 0, currency: 'USD', createdAt: '2026-06-15T10:05:00Z' },
        { id: 'p3', method: 'card', status: 'pending', amount: 4000, refundAmount: 0, currency: 'USD', createdAt: '2026-06-15T10:10:00Z' },
      ],
      [
        { id: 'i1', orderId: '1', productId: 'prod-1', quantity: 1, price: 5000 },
        { id: 'i2', orderId: '2', productId: 'prod-2', quantity: 3, price: 3000 },
      ],
      [
        { id: 'prod-1', name: 'Active Mug', categoryId: 'cat-1' },
        { id: 'prod-2', name: 'Cancelled Mug', categoryId: 'cat-2' },
      ],
      [
        { id: 'cat-1', name: 'Mugs' },
        { id: 'cat-2', name: 'Cancelled' },
      ],
      'week',
      now,
    )

    expect(analytics.paymentMethods).toHaveLength(1)
    expect(analytics.paymentMethods[0]?.amount).toBe(5000)
    expect(analytics.dailyOrders[0]?.value).toBe(5000)
    expect(analytics.dailyOrders[0]?.orders).toBe(1)
    expect(analytics.topProducts.map(p => p.productId)).toEqual(['prod-1'])
  })

  it('detaches all taggable_models on TagDestroy (#58) and hardens Team actions (#59)', () => {
    const tagDestroy = read('storage/framework/defaults/app/Actions/Dashboard/Content/TagDestroyAction.ts')
    expect(tagDestroy).not.toContain(".where('taggable_type', '=', 'posts')")

    const invite = read('storage/framework/defaults/app/Actions/Dashboard/Teams/TeamInviteAction.ts')
    const resend = read('storage/framework/defaults/app/Actions/Dashboard/Teams/TeamInvitationResendAction.ts')
    const people = read('storage/framework/defaults/app/Actions/Dashboard/Teams/TeamPeopleIndexAction.ts')

    expect(invite).toContain('whereRaw(raw`LOWER(email) = ${email}`)')
    expect(invite).not.toContain("whereRaw('LOWER(email) = ?'")
    expect(resend).not.toContain("whereRaw('LOWER(email) = ?'")
    expect(invite.indexOf('deliverTeamInvitation(')).toBeLessThan(invite.indexOf('logActivity('))
    expect(resend.indexOf('deliverTeamInvitation(')).toBeLessThan(resend.indexOf('logActivity('))
    expect(people).toContain('.limit(1000)')
    expect(people).toContain('.limit(500)')
  })

  it('hardens mail preferences, captured mail, InboxSend, NotificationRetry, Monitoring actions, post-input, and recovery-input (#74, #76, #77)', () => {
    expect(() => normalizeStringList(JSON.stringify(['x'.repeat(256)]), 'labels')).toThrow(/255/)
    expect(positiveNumber(1.5, 10)).toBe(10)
    expect(positiveNumber(Number.POSITIVE_INFINITY, 10)).toBe(10)
    expect(positiveNumber(5, 10)).toBe(5)

    expect(read('storage/framework/defaults/app/Actions/Dashboard/Email/InboxPreferenceUpdateAction.ts')).toContain('validIsoDay(')
    expect(read('storage/framework/defaults/app/Actions/Dashboard/Email/InboxSendAction.ts')).toContain('Email subject cannot contain newline characters.')
    expect(read('storage/framework/defaults/app/Actions/Dashboard/Email/captured-mail.ts')).toContain('const raw = LogEmailDriver.captured()[index]')
    expect(read('storage/framework/defaults/app/Actions/Dashboard/Content/post-input.ts')).toContain('.slice(0, 50)')
    expect(read('storage/framework/defaults/app/Actions/Dashboard/Notifications/NotificationDeliveryRetryAction.ts')).toContain("status === 'pending' && !force")

    for (const file of [
      'ErrorIndexAction.ts',
      'ErrorStatsAction.ts',
      'ErrorTimelineAction.ts',
      'ErrorGroupAction.ts',
      'ErrorShowAction.ts',
      'ErrorResolveAction.ts',
      'ErrorIgnoreAction.ts',
      'ErrorUnresolveAction.ts',
      'ErrorDestroyAction.ts',
    ]) {
      expect(read(`storage/framework/defaults/app/Actions/Monitoring/${file}`)).toContain('dashboardOperationalError(')
    }
  })
})
