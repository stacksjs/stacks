import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { commerceCouponBoundsError } from '../../storage/framework/defaults/app/Actions/Commerce/commerce-action'
import { discountWriteData } from '../../storage/framework/defaults/app/Actions/Dashboard/Commerce/discount-records'
import PaymentRefundAction from '../../storage/framework/defaults/app/Actions/Dashboard/Commerce/PaymentRefundAction'
import { upsellWriteData } from '../../storage/framework/defaults/app/Actions/Dashboard/Commerce/upsell-offer-records'

const ROOT = resolve(import.meta.dir, '../..')
const read = (rel: string): string => readFileSync(resolve(ROOT, rel), 'utf8')

function fakeRequest(params: Record<string, unknown>, routeParams: Record<string, string> = {}) {
  return {
    get: (key: string) => params[key],
    getParam: (key: string) => routeParams[key] ?? '',
  } as any
}

describe('Round 4 Phase 2b: Commerce financial integrity & validation', () => {
  it('rejects invalid customerId strings instead of silently dropping customers in POS checkout (#43)', () => {
    const pos = read('storage/framework/defaults/app/Actions/Dashboard/Commerce/CommercePosCheckoutAction.ts')
    expect(pos).toContain('const hasCustomer = rawCustomerId !== undefined && rawCustomerId !== null && rawCustomerId !== \'\'')
    expect(pos).toContain('if (hasCustomer && (!Number.isSafeInteger(customerId) || customerId <= 0))')
  })

  it('rejects decimal refund amounts without silent Math.trunc truncation (#44)', async () => {
    const floatRes = await PaymentRefundAction.handle(fakeRequest({ amount: 19.99 }, { id: '5' }))
    expect(floatRes.status).toBe(422)

    const floatStrRes = await PaymentRefundAction.handle(fakeRequest({ amount: '19.99' }, { id: '5' }))
    expect(floatStrRes.status).toBe(422)

    const zeroRes = await PaymentRefundAction.handle(fakeRequest({ amount: 0 }, { id: '5' }))
    expect(zeroRes.status).toBe(422)

    const badIdRes = await PaymentRefundAction.handle(fakeRequest({ amount: 500 }, { id: '5abc' }))
    expect(badIdRes.status).toBe(404)
  })

  it('validates merged existing + incoming coupon state on partial PATCH (#45)', () => {
    const over100 = commerceCouponBoundsError(
      fakeRequest({ discount_value: 150 }),
      { discount_type: 'percentage', discount_value: 20 },
    )
    expect(over100?.status).toBe(422)

    const switchToPercentage = commerceCouponBoundsError(
      fakeRequest({ discount_type: 'percentage' }),
      { discount_type: 'fixed_amount', discount_value: 500 },
    )
    expect(switchToPercentage?.status).toBe(422)

    const badEndDate = commerceCouponBoundsError(
      fakeRequest({ end_date: '2026-01-01' }),
      { start_date: '2026-02-01' },
    )
    expect(badEndDate?.status).toBe(422)

    const okPartial = commerceCouponBoundsError(
      fakeRequest({ discount_value: 25 }),
      { discount_type: 'percentage', discount_value: 10 },
    )
    expect(okPartial).toBeUndefined()

    const couponUpdate = read('storage/framework/defaults/app/Actions/Commerce/CouponUpdateAction.ts')
    expect(couponUpdate).toContain('await coupons.fetchById(id)')
    expect(couponUpdate).toContain('commerceCouponBoundsError(request, existing')
  })

  it('enforces gift card balance invariants for numeric strings and partial PATCHes and mounts balance route (#46)', () => {
    const store = read('storage/framework/defaults/app/Actions/Commerce/GiftCardStoreAction.ts')
    const update = read('storage/framework/defaults/app/Actions/Commerce/GiftCardUpdateAction.ts')
    const routes = read('storage/framework/defaults/routes/dashboard-api.ts')

    expect(store).toContain('Number(data.initial_balance)')
    expect(store).toContain('currentBalance > initialBalance')
    expect(update).toContain('await giftCards.fetchById(id)')
    expect(update).toContain('mergedCurrent > mergedInitial')
    expect(routes).toContain("guard(route.patch('/commerce/gift-cards/{id}/balance', 'Actions/Commerce/GiftCardUpdateBalanceAction'))")
  })

  it('rejects calendar-rollover dates like 2026-02-31 in Discounts and Upsells (#64)', () => {
    const discountBad = discountWriteData({
      title: 'Spring Sale',
      method: 'automatic',
      type: 'percentage',
      value: 10,
      startsAt: '2026-02-31',
    })
    expect('errors' in discountBad && Boolean(discountBad.errors.startsAt)).toBe(true)

    const upsellBad = upsellWriteData({
      name: 'Post Purchase',
      offerProductId: 1,
      startsAt: '2026-02-31',
    })
    expect('errors' in upsellBad && Boolean(upsellBad.errors.startsAt)).toBe(true)
  })

  it('wraps deleteUpsellOffer in a transaction (#65) and guards optionCount against non-JSON brackets (#66)', () => {
    const upsellList = read('storage/framework/defaults/app/Actions/Dashboard/Commerce/commerce-upsell-list.ts')
    const variantList = read('storage/framework/defaults/app/Actions/Dashboard/Commerce/commerce-product-variant-list.ts')

    expect(upsellList).toContain('txHost.transaction().execute(')
    expect(variantList).toContain('json_valid(v.options)')
    expect(variantList).toContain('JSON_VALID(v.options)')
    expect(variantList).not.toContain('CAST(v.options AS JSON)')
  })
})
