import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { MAX_COMMERCE_EXPORT_ROWS } from '../../storage/framework/defaults/app/Actions/Dashboard/Commerce/commerce-sql'
import { localErrorId } from '../../storage/framework/defaults/app/Actions/Monitoring/error-provider'

const ROOT = resolve(import.meta.dir, '../..')
const read = (rel: string): string => readFileSync(resolve(ROOT, rel), 'utf8')

describe('Round 4 Phase 2c: Bounded exports, SQL aggregations & OOM prevention', () => {
  it('caps all 7 Commerce CSV export readers at MAX_COMMERCE_EXPORT_ROWS (#47)', () => {
    expect(MAX_COMMERCE_EXPORT_ROWS).toBe(25_000)
    const listFiles = [
      'commerce-coupon-list.ts',
      'commerce-customer-list.ts',
      'commerce-gift-card-list.ts',
      'commerce-order-list.ts',
      'commerce-payment-list.ts',
      'commerce-print-log-list.ts',
      'commerce-product-list.ts',
    ]
    for (const file of listFiles) {
      const src = read(`storage/framework/defaults/app/Actions/Dashboard/Commerce/${file}`)
      expect(src).toContain('maxRows: number = MAX_COMMERCE_EXPORT_ROWS')
      expect(src).toContain('records.length < maxRows')
    }
  })

  it('delegates legacy OrderExportAction to formula-safe CSV export with nosniff (#48)', () => {
    const src = read('storage/framework/defaults/app/Actions/Commerce/OrderExportAction.ts')
    expect(src).toContain('ordersCsv(await readOrdersForExport(query), minorToInput)')
    expect(src).toContain('text/csv; charset=utf-8')
    expect(src).toContain('X-Content-Type-Options')
    expect(src).toContain('private, no-store')
  })

  it('aggregates home revenue in SQL with dialect-safe asText in Home & Stats (#49)', () => {
    const home = read('storage/framework/defaults/app/Actions/Dashboard/DashboardHomeAction.ts')
    const stats = read('storage/framework/defaults/app/Actions/Dashboard/DashboardStatsAction.ts')
    expect(home).toContain('SUM(total_amount) AS total')
    expect(home).toContain('GROUP BY currency')
    expect(home).toContain("asText('status', getDatabaseDialect())")
    expect(stats).toContain("asText('status', getDatabaseDialect())")
  })

  it('uses SQL GROUP BY in AuthorIndexAction and bounds Category/Tag/EmailList/Delivery/ProductDetail queries (#50, #67, #68, #71)', () => {
    const author = read('storage/framework/defaults/app/Actions/Dashboard/Content/AuthorIndexAction.ts')
    expect(author).toContain(".groupBy('author_id')")
    expect(author).toContain('.limit(1000)')

    expect(read('storage/framework/defaults/app/Actions/Dashboard/Content/CategoryIndexAction.ts')).toContain('.limit(1000)')
    expect(read('storage/framework/defaults/app/Actions/Dashboard/Content/TagIndexAction.ts')).toContain('.limit(1000)')
    expect(read('storage/framework/defaults/app/Actions/Dashboard/Commerce/CommerceProductDetailAction.ts')).toContain('.limit(500)')
    expect(read('storage/framework/defaults/app/Actions/Dashboard/Marketing/ListIndexAction.ts')).toContain('.limit(500)')
    expect(read('storage/framework/defaults/app/Actions/Dashboard/Marketing/CampaignIndexAction.ts')).toContain('.limit(500)')

    for (const file of [
      'CourierIndexAction.ts',
      'ShippingMethodIndexAction.ts',
      'ShippingRateIndexAction.ts',
      'ShippingZoneIndexAction.ts',
      'DigitalDeliveryIndexAction.ts',
    ]) {
      expect(read(`storage/framework/defaults/app/Actions/Dashboard/Commerce/${file}`)).toContain('.limit(1000)')
    }
    const deliveryOverview = read('storage/framework/defaults/app/Actions/Dashboard/Commerce/commerce-delivery-overview.ts')
    expect(deliveryOverview).toContain('LIMIT 1000')
    expect(deliveryOverview).toContain('LIMIT 2000')
    expect(deliveryOverview).toContain('i += 500')
  })

  it('bounds InboxActivityAction with UTC bucketing (#51, #75), paginates ErrorGroupAction (#52), and validates localErrorId strictly (#76)', () => {
    const inbox = read('storage/framework/defaults/app/Actions/Dashboard/Email/InboxActivityAction.ts')
    expect(inbox).toContain('.limit(10_000)')
    expect(inbox).toContain('Date.UTC(')
    expect(inbox).toContain('bucketIndexFor(')

    const errGroup = read('storage/framework/defaults/app/Actions/Monitoring/ErrorGroupAction.ts')
    const errFetch = read('storage/framework/core/commerce/src/errors/fetch.ts')
    expect(errGroup).toContain('Math.min(rawPerPage, 100)')
    expect(errFetch).toContain('.limit(perPage)')
    expect(errFetch).toContain('.offset(offset)')

    expect(localErrorId('42')).toBe(42)
    expect(localErrorId(7)).toBe(7)
    expect(localErrorId('12abc')).toBeUndefined()
    expect(localErrorId('0')).toBeUndefined()
    expect(localErrorId('-5')).toBeUndefined()
  })

  it('bounds Sales/Marketing/Web analytics & aggregates GetAverageReleaseTime in SQL (#69, #70)', () => {
    const sales = read('storage/framework/defaults/app/Actions/Dashboard/Analytics/SalesAnalyticsAction.ts')
    const marketing = read('storage/framework/defaults/app/Actions/Dashboard/Analytics/MarketingAnalyticsAction.ts')
    const web = read('storage/framework/defaults/app/Actions/Dashboard/Analytics/web-analytics-provider.ts')
    const releases = read('storage/framework/defaults/app/Actions/Dashboard/Library/GetAverageReleaseTime.ts')

    expect(sales).toContain('sqlDateTime(')
    expect(sales).toContain('MAX_ORDER_ITEMS = 50_000')
    expect(marketing).toContain('.select(')
    expect(marketing).toContain('.limit(5_000)')
    expect(marketing).toContain('sqlDateTime(')
    expect(web).toContain('sqlDateTime(')
    expect(web).toContain('truncated: true')
    expect(releases).toContain("db.fn.min('created_at')")
    expect(releases).toContain("db.fn.max('created_at')")
  })
})
