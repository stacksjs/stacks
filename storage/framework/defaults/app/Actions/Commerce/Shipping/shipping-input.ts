import type { RequestInstance } from '@stacksjs/types'
import { commerceAliasError, commerceMinorAmountAliasError } from '../commerce-action'

export function shippingMethodError(request: RequestInstance, create: boolean): Response | undefined {
  const baseRequired = create || request.get('base_rate') !== undefined || request.get('baseRate') !== undefined
  return commerceAliasError(request, ['base_rate', 'free_shipping'])
    ?? commerceMinorAmountAliasError(request, ['base_rate', 'baseRate'], 'Base rate', { required: baseRequired })
    ?? commerceMinorAmountAliasError(request, ['free_shipping', 'freeShipping'], 'Free shipping threshold')
}
