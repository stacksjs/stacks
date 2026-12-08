import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  commerceCouponBoundsError,
  commerceMinorAmountAliasError,
  commerceOrderStatusError,
} from '../../storage/framework/defaults/app/Actions/Commerce/commerce-action'

function mockRequest(values: Record<string, unknown>) {
  return {
    get: (key: string) => values[key],
    getParam: (key: string) => values[key],
  } as any
}

describe('Round 2 commerce financial validation & integrity', () => {
  test('commerceMinorAmountAliasError rejects decimals and negatives under either camelCase or snake_case', () => {
    expect(commerceMinorAmountAliasError(mockRequest({ totalAmount: 19.99 }), ['total_amount', 'totalAmount'], 'Total amount')?.status).toBe(422)
    expect(commerceMinorAmountAliasError(mockRequest({ total_amount: -5 }), ['total_amount', 'totalAmount'], 'Total amount')?.status).toBe(422)
    expect(commerceMinorAmountAliasError(mockRequest({ totalAmount: 1999 }), ['total_amount', 'totalAmount'], 'Total amount')).toBeUndefined()
    expect(commerceMinorAmountAliasError(mockRequest({}), ['total_amount', 'totalAmount'], 'Total amount', { required: true })?.status).toBe(422)
  })

  test('commerceOrderStatusError accepts canonical statuses and rejects arbitrary strings', () => {
    expect(commerceOrderStatusError(mockRequest({ status: 'PENDING' }))).toBeUndefined()
    expect(commerceOrderStatusError(mockRequest({ status: 'delivered' }))).toBeUndefined()
    expect(commerceOrderStatusError(mockRequest({ status: 'totally_bogus' }))?.status).toBe(422)
  })

  test('commerceCouponBoundsError rejects >100% percentage coupons, fractional fixed amounts, and inverted dates', () => {
    expect(commerceCouponBoundsError(mockRequest({ discountType: 'percentage', discountValue: 150 }))?.status).toBe(422)
    expect(commerceCouponBoundsError(mockRequest({ discountType: 'percentage', discountValue: 25 }))).toBeUndefined()
    expect(commerceCouponBoundsError(mockRequest({ discountType: 'fixed_amount', discountValue: 12.5 }))?.status).toBe(422)
    expect(commerceCouponBoundsError(mockRequest({ discountType: 'fixed_amount', discountValue: 500 }))).toBeUndefined()
    expect(commerceCouponBoundsError(mockRequest({ startDate: '2026-12-10', endDate: '2026-12-01' }))?.status).toBe(422)
    expect(commerceCouponBoundsError(mockRequest({ startDate: '2026-12-01', endDate: '2026-12-10' }))).toBeUndefined()
  })

  test('ReviewUpdate, GiftCard, Payment, LicenseTransfer, and Discount write contracts are enforced', () => {
    const reviewUpdate = readFileSync(resolve('storage/framework/defaults/app/Actions/Commerce/ReviewUpdateAction.ts'), 'utf8')
    expect(reviewUpdate).toContain("'is_approved'")
    expect(reviewUpdate).toContain("'isApproved'")

    const giftStore = readFileSync(resolve('storage/framework/defaults/app/Actions/Commerce/GiftCardStoreAction.ts'), 'utf8')
    const giftUpdate = readFileSync(resolve('storage/framework/defaults/app/Actions/Commerce/GiftCardUpdateAction.ts'), 'utf8')
    const giftBal = readFileSync(resolve('storage/framework/defaults/app/Actions/Commerce/GiftCardUpdateBalanceAction.ts'), 'utf8')
    expect(giftStore).toContain("'current_balance'")
    expect(giftUpdate).toContain("'current_balance'")
    expect(giftUpdate).toContain("'last_used_date'")
    expect(giftBal).toContain('!Number.isSafeInteger(amount) || amount === 0')
    expect(giftBal).not.toContain('error: error.message,\n        }, 400)')

    const payStore = readFileSync(resolve('storage/framework/defaults/app/Actions/Commerce/PaymentStoreAction.ts'), 'utf8')
    const payUpdate = readFileSync(resolve('storage/framework/defaults/app/Actions/Commerce/PaymentUpdateAction.ts'), 'utf8')
    expect(payStore).toContain('model: Payment')
    expect(payUpdate).toContain('model: Payment')
    expect(payUpdate).not.toContain("'refund_amount'")

    const licenseTransfer = readFileSync(resolve('storage/framework/defaults/app/Actions/Commerce/Licensing/LicenseTransferAction.ts'), 'utf8')
    expect(licenseTransfer).toContain('return answer(async () =>')
    expect(licenseTransfer).toContain('No license matching that key and email address was found.')

    const discountWrite = readFileSync(resolve('storage/framework/defaults/app/Actions/Dashboard/Commerce/commerce-discount-write.ts'), 'utf8')
    expect(discountWrite).toContain('if (mutationCount(result) === 0 && !row)')
  })
})
