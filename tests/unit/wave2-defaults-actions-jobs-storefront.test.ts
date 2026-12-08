import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as cmsModule from '@stacksjs/cms'
import * as commerceModule from '@stacksjs/commerce'
import * as notificationsModule from '@stacksjs/notifications'
import saasConfig from '../../config/saas'
import BuddyProcessStreamAction from '../../storage/framework/defaults/app/Actions/Buddy/BuddyProcessStreamAction'
import AuthorShowAction from '../../storage/framework/defaults/app/Actions/Cms/AuthorShowAction'
import CategorizableShowAction from '../../storage/framework/defaults/app/Actions/Cms/CategorizableShowAction'
import CommentIndexAction from '../../storage/framework/defaults/app/Actions/Cms/CommentIndexAction'
import CommentShowAction from '../../storage/framework/defaults/app/Actions/Cms/CommentShowAction'
import PostShowAction from '../../storage/framework/defaults/app/Actions/Cms/PostShowAction'
import TaggableShowAction from '../../storage/framework/defaults/app/Actions/Cms/TaggableShowAction'
import WaitlistProductQuantityDistributionAction from '../../storage/framework/defaults/app/Actions/Commerce/WaitlistProductQuantityDistributionAction'
import ContactAction from '../../storage/framework/defaults/app/Actions/ContactAction'
import UnsubscribeAction from '../../storage/framework/defaults/app/Actions/UnsubscribeAction'
import OptimizeStorageImageJob from '../../storage/framework/defaults/app/Jobs/OptimizeStorageImageJob'
import { resolvePruneQueryLogsSchedule } from '../../storage/framework/defaults/app/Jobs/PruneQueryLogsJob'
import SendNotificationJob, { resetDeliveredNotificationTracking } from '../../storage/framework/defaults/app/Jobs/SendNotificationJob'
import TranscodeStorageVideoJob, { assertSafeStorageMediaPath } from '../../storage/framework/defaults/app/Jobs/TranscodeStorageVideoJob'

const ROOT = resolve(import.meta.dir, '../..')

describe('wave 2 defaults actions, jobs & storefront fixes (#180-#186, #189-#192, #195-#197)', () => {
  afterEach(() => {
    resetDeliveredNotificationTracking()
  })

  test('#180 & #190: CMS and top-level sitemaps escape XML, cap URLs, and avoid SQLite-only = 1 on PostgreSQL', () => {
    const cmsSitemap = readFileSync(resolve(ROOT, 'storage/framework/defaults/app/Actions/Cms/SitemapAction.ts'), 'utf8')
    expect(cmsSitemap).toContain('escapeXml(')
    expect(cmsSitemap).toContain('MAX_SITEMAP_URLS = 50_000')
    expect(cmsSitemap).toContain('Number.isNaN(parsed.getTime())')

    const topSitemap = readFileSync(resolve(ROOT, 'storage/framework/defaults/app/Actions/SitemapAction.ts'), 'utf8')
    expect(topSitemap).toContain('dialect === \'postgres\' || dialect === \'postgresql\' ? true : 1')
    expect(topSitemap).toContain('discoverProducts query failed')
  })

  test('#181: CommentIndexAction reads query params, validates inputs, and paginates', async () => {
    const badRes = await CommentIndexAction.handle({
      get: () => undefined,
      getParam: () => undefined,
    } as never) as Response
    expect(badRes.status).toBe(422)

    const spy = spyOn(cmsModule.comments, 'fetchCommentsByCommentables').mockResolvedValue([
      { id: 1 },
      { id: 2 },
      { id: 3 },
    ] as never)
    try {
      const okRes = await CommentIndexAction.handle({
        get: (k: string) => ({ commentables_id: '42', commentables_type: 'posts', page: '2', per_page: '2' } as Record<string, string>)[k],
        getParam: () => undefined,
      } as never) as Response
      expect(okRes.status).toBe(200)
      const body = await okRes.json() as { data: unknown[], meta: { page: number, perPage: number, total: number } }
      expect(spy).toHaveBeenCalledWith(422 - 380, 'posts')
      expect(body.data).toEqual([{ id: 3 }])
      expect(body.meta).toEqual({ page: 2, perPage: 2, total: 3 })
    }
    finally {
      spy.mockRestore()
    }
  })

  test('#182: WaitlistProductQuantityDistributionAction reads query params, defaults dates, and guards empty Math.min/max', async () => {
    const spy = spyOn(commerceModule.waitlists.products, 'fetchCountByAllQuantities').mockResolvedValue({} as never)
    try {
      const res = await WaitlistProductQuantityDistributionAction.handle({
        get: () => undefined,
        getParam: () => undefined,
      } as never) as Response
      expect(res.status).toBe(200)
      const body = await res.json() as { data: unknown[], minQuantity: number, maxQuantity: number, totalOrders: number }
      expect(body.data).toEqual([])
      expect(body.totalOrders).toBe(0)
      expect(body.minQuantity).toBe(0)
      expect(body.maxQuantity).toBe(0)
    }
    finally {
      spy.mockRestore()
    }
  })

  test('#183-#186: SendCampaignJob, LogFetchStatsAction, Sales/EventAnalytics, and Storefront views avoid N+1/unbounded loads and sqlite hardcoding', () => {
    const sendCampaign = readFileSync(resolve(ROOT, 'storage/framework/defaults/app/Jobs/SendCampaignJob.ts'), 'utf8')
    expect(sendCampaign).toContain('.whereIn(\'subscriber_id\', subscriberIds)')
    expect(sendCampaign).toContain('eb.fn.countAll()')
    expect(sendCampaign).toContain('updateTable(\'campaigns\')')

    const logStats = readFileSync(resolve(ROOT, 'storage/framework/defaults/app/Actions/Logs/LogFetchStatsAction.ts'), 'utf8')
    expect(logStats).toContain('groupBy(\'hour_bucket\')')
    expect(logStats).toContain('.limit(MAX_FALLBACK_ROWS)')

    const sales = readFileSync(resolve(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Analytics/SalesAnalyticsAction.ts'), 'utf8')
    expect(sales).toContain('.where(\'created_at\', \'>=\', cutoff)')
    const events = readFileSync(resolve(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Analytics/EventAnalyticsAction.ts'), 'utf8')
    expect(events).toContain('.where(\'created_at\', \'>=\', cutoff)')

    const cartView = readFileSync(resolve(ROOT, 'storage/framework/defaults/resources/views/cart.stx'), 'utf8')
    expect(cartView).toContain('readStorefrontAsync')
    expect(cartView).not.toContain('bun:sqlite')
    const contactView = readFileSync(resolve(ROOT, 'storage/framework/defaults/resources/views/checkout/contact.stx'), 'utf8')
    expect(contactView).toContain('readStorefrontAsync')
    expect(contactView).not.toContain('bun:sqlite')
  })

  test('#189 & #191: BuddyProcessStreamAction omits wildcard CORS & cleans up on cancel; file-manager blocks XML/XSL and preserves empty dirs', () => {
    const streamSrc = readFileSync(resolve(ROOT, 'storage/framework/defaults/app/Actions/Buddy/BuddyProcessStreamAction.ts'), 'utf8')
    expect(streamSrc).not.toContain('\'Access-Control-Allow-Origin\': \'*\'')
    expect(streamSrc).toContain('cancel()')
    expect(BuddyProcessStreamAction.method).toBe('POST')

    const fmSrc = readFileSync(resolve(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Content/file-manager.ts'), 'utf8')
    expect(fmSrc).toContain('\'.xml\'')
    expect(fmSrc).toContain('\'.xsl\'')
    expect(fmSrc).toContain('\'.xslt\'')
    expect(fmSrc).toContain('\'application/xml\'')
    expect(fmSrc).toContain('await selected.adapter.createDirectory(to)')
  })

  test('#192: SendNotificationJob skips already-delivered channels on retry', async () => {
    const calls: string[][] = []
    let attempt = 0
    const spy = spyOn(notificationsModule, 'notify').mockImplementation(async (_recipient, _payload, channels) => {
      attempt++
      const list = Array.isArray(channels) ? channels : [channels ?? 'email']
      calls.push([...list] as string[])
      if (attempt === 1) {
        return [
          { channel: 'email', success: true },
          { channel: 'sms', success: false, error: new Error('transient sms error') },
        ] as never
      }
      return list.map(ch => ({ channel: ch, success: true })) as never
    })

    try {
      const payload = {
        recipient: { email: 'user@example.com', phone: '+15551234567' },
        payload: { subject: 'Alert', body: 'Hello' },
        channels: ['email', 'sms'] as Array<'email' | 'sms'>,
        options: { idempotencyKey: 'notif-retry-test-1' } as never,
      }
      await expect(SendNotificationJob.handle!(payload)).rejects.toThrow(/sms/)
      const retryRes = await SendNotificationJob.handle!(payload)
      expect(retryRes.failed).toBe(0)
      expect(calls).toEqual([['email', 'sms'], ['sms']])
    }
    finally {
      spy.mockRestore()
    }
  })

  test('#195: config/saas.ts removes hardcoded placeholder secret and PruneQueryLogsJob generates valid cron', () => {
    expect(saasConfig.webhook.secret).not.toBe('your-webhook-secret')
    expect(saasConfig.webhook.endpoint).not.toBe('your-webhook-endpoint')
    expect(resolvePruneQueryLogsSchedule(24)).toBe('0 0 * * *')
    expect(resolvePruneQueryLogsSchedule(6)).toBe('0 */6 * * *')
    expect(resolvePruneQueryLogsSchedule(0)).toBe('0 0 * * *')
    expect(resolvePruneQueryLogsSchedule(undefined)).toBe('0 0 * * *')
  })

  test('#196: CMS show actions validate numeric IDs, ContactAction returns 422, UnsubscribeAction returns 400 + utf-8', async () => {
    const badIdReq = { getParam: () => 'not-a-number' }
    expect(((await PostShowAction.handle(badIdReq as never)) as Response).status).toBe(400)
    expect(((await AuthorShowAction.handle(badIdReq as never)) as Response).status).toBe(400)
    expect(((await CommentShowAction.handle(badIdReq as never)) as Response).status).toBe(400)
    expect(((await CategorizableShowAction.handle(badIdReq as never)) as Response).status).toBe(400)
    expect(((await TaggableShowAction.handle(badIdReq as never)) as Response).status).toBe(400)

    const badContact = await ContactAction.handle({
      get: (k: string) => ({ name: 'Test', email: 'not-an-email', message: 'hi' } as Record<string, string>)[k],
    } as never) as Response
    expect(badContact.status).toBe(422)

    const missingUnsub = await UnsubscribeAction.handle({
      get: () => '',
    } as never) as Response
    expect(missingUnsub.status).toBe(400)
    expect(missingUnsub.headers.get('content-type')).toContain('charset=utf-8')

    const emailRoutes = readFileSync(resolve(ROOT, 'storage/framework/defaults/routes/email.ts'), 'utf8')
    expect(emailRoutes).toContain('email.unsubscribe\').rateLimit(')
  })

  test('#197: Media jobs reject traversal/unsafe paths', async () => {
    expect(() => assertSafeStorageMediaPath('../secret.mp4', 'TranscodeStorageVideo')).toThrow(/traversal/i)
    expect(() => assertSafeStorageMediaPath('/etc/passwd', 'TranscodeStorageVideo')).toThrow(/Invalid storage path/i)
    expect(() => assertSafeStorageMediaPath('a\\b.mp4', 'TranscodeStorageVideo')).toThrow(/Invalid storage path/i)
    expect(assertSafeStorageMediaPath('uploads/video.mp4', 'TranscodeStorageVideo')).toBe('uploads/video.mp4')

    await expect(TranscodeStorageVideoJob.handle!({
      disk: 'public',
      path: '../../etc/passwd',
      profile: 'standard' as never,
    })).rejects.toThrow(/traversal/i)

    await expect(OptimizeStorageImageJob.handle!({
      disk: 'public',
      path: '../outside.png',
    })).rejects.toThrow(/traversal/i)
  })
})
