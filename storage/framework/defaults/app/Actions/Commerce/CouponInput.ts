import type { RequestInstance } from '@stacksjs/types'
import { isCalendarDate } from '@stacksjs/datetime'
import { response } from '@stacksjs/router'
import { positiveIdOrNull } from '@stacksjs/validation/input'
import { commerceAliasError } from './commerce-action'

export function couponInputError(request: RequestInstance, data: Record<string, unknown>): Response | undefined {
  const conflict = commerceAliasError(request, [
    'is_active', 'discount_type', 'discount_value', 'min_order_amount', 'max_discount_amount',
    'free_product_id', 'usage_limit', 'start_date', 'end_date',
  ], ['product_id'])
  if (conflict)
    return conflict

  const value = data.discount_value

  if (value !== undefined) {
    const amount = typeof value === 'string' && /^(?:\d+\.?\d*|\.\d+)$/.test(value.trim()) ? Number(value) : value
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0.01)
      return response.json({ message: 'Discount value must be a positive decimal number.' }, 422)
  }

  if (data.usage_limit != null && positiveIdOrNull(data.usage_limit) === null)
    return response.json({ message: 'Usage limit must be a positive whole number.' }, 422)

  for (const field of ['start_date', 'end_date']) {
    if (data[field] != null && !isCalendarDate(data[field]))
      return response.json({ message: `${field} must be a valid date in YYYY-MM-DD format.` }, 422)
  }
}
