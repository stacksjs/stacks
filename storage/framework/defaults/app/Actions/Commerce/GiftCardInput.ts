import type { RequestInstance } from '@stacksjs/types'
import { response } from '@stacksjs/router'
import { commerceAliasError } from './commerce-action'

export function giftCardInputError(request: RequestInstance): Response | undefined {
  const conflict = commerceAliasError(request, [
    'purchaser_id', 'recipient_email', 'recipient_name', 'personal_message', 'is_digital',
    'is_reloadable', 'is_active', 'expiry_date', 'last_used_date', 'template_id',
  ], ['customer_id'])
  if (conflict)
    return conflict

  for (const field of ['initial_balance', 'initialBalance', 'current_balance', 'currentBalance']) {
    const value = request.get<unknown>(field)
    if (value === null || value === '')
      return response.json({ message: 'A supplied balance cannot be blank.' }, 422)
  }
}
