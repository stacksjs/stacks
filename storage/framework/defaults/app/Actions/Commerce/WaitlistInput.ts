import type { RequestInstance } from '@stacksjs/types'
import { parseSqlDateTime, sqlDateTimeInput } from '@stacksjs/database/runtime'
import { response } from '@stacksjs/router'
import { positiveIdOrNull } from '@stacksjs/validation/input'
import { commerceAliasError } from './commerce-action'

export function prepareWaitlistInput(request: RequestInstance, data: Record<string, unknown>, kind: 'product' | 'restaurant'): Response | undefined {
  const product = kind === 'product'
  const dates = product ? ['notified_at', 'purchased_at', 'cancelled_at'] : ['check_in_time', 'seated_at', 'no_show_at', 'cancelled_at']
  const fields = product ? ['notification_preference'] : ['party_size', 'table_preference', 'quoted_wait_time', 'actual_wait_time', 'queue_position']
  const conflict = commerceAliasError(request, [...fields, ...dates], product ? ['product_id', 'customer_id'] : ['customer_id'])
  if (conflict)
    return conflict

  const size = product ? 'quantity' : 'party_size'
  if (data[size] !== undefined && positiveIdOrNull(data[size]) === null)
    return response.json({ message: `${size} must be a positive whole number.` }, 422)
  if (data.queue_position != null && positiveIdOrNull(data.queue_position) === null)
    return response.json({ message: 'Queue position must be a positive whole number.' }, 422)

  for (const field of dates) {
    if (data[field] == null)
      continue

    const normalized = sqlDateTimeInput(data[field])
    const date = typeof normalized === 'string' ? parseSqlDateTime(normalized) : null
    if (!date)
      return response.json({ message: `${field} must be a valid timestamp.` }, 422)

    data[field] = date
  }
}
