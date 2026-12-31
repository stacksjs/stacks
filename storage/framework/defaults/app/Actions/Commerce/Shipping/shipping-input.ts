import type { RequestInstance } from '@stacksjs/types'
import { response } from '@stacksjs/router'
import { InputValidationError, parseNumberInput, positiveIdOrNull } from '@stacksjs/validation/input'
import { commerceAliasError, commerceMinorAmountAliasError } from '../commerce-action'

export function shippingMethodError(request: RequestInstance, create: boolean): Response | undefined {
  const baseRequired = create || request.get('base_rate') !== undefined || request.get('baseRate') !== undefined
  return commerceAliasError(request, ['base_rate', 'free_shipping'])
    ?? commerceMinorAmountAliasError(request, ['base_rate', 'baseRate'], 'Base rate', { required: baseRequired })
    ?? commerceMinorAmountAliasError(request, ['free_shipping', 'freeShipping'], 'Free shipping threshold')
}

// A null patch must not be validated against the previous value and then written as null.
function nonNegativeError(request: RequestInstance, fields: string[], integer: boolean): Response | undefined {
  for (const field of fields) {
    const value = request.get(field)
    if (value === undefined)
      continue

    try {
      if (parseNumberInput(value, field, 0, Infinity, integer) === null)
        return response.json({ message: `${field} must be a number.` }, 422)
    }
    catch (error) {
      if (error instanceof InputValidationError)
        return response.json({ message: error.message }, 422)

      throw error
    }
  }
}

// Shipping also accepts historical shippingmethod_id and shippingzone_id columns.
function relationError(request: RequestInstance, fields: string[], nullable = false): Response | undefined {
  let seen: number | null | undefined

  for (const field of fields) {
    const value = request.get(field)
    if (value === undefined)
      continue

    const id = positiveIdOrNull(value)
    if (id === null && !(nullable && value === null))
      return response.json({ message: `${field} must be a positive integer.` }, 422)
    if (seen !== undefined && seen !== id)
      return response.json({ message: `Conflicting values provided for ${fields[0]}.` }, 422)

    seen = id
  }
}

const methodFields = ['shipping_method_id', 'shippingMethodId', 'shippingmethod_id']

export function shippingZoneError(request: RequestInstance): Response | undefined {
  return commerceAliasError(request, ['postal_codes'])
    ?? relationError(request, methodFields, true)
}

export function shippingRateError(request: RequestInstance): Response | undefined {
  return commerceAliasError(request, ['weight_from', 'weight_to'])
    ?? relationError(request, methodFields)
    ?? relationError(request, ['shipping_zone_id', 'shippingZoneId', 'shippingzone_id'])
    ?? nonNegativeError(request, ['weight_from', 'weightFrom', 'weight_to', 'weightTo'], false)
    ?? nonNegativeError(request, ['rate'], true)
}

export function deliveryRouteError(request: RequestInstance): Response | undefined {
  return commerceAliasError(request, ['delivery_time', 'total_distance', 'last_active'])
    ?? relationError(request, ['courier_id', 'courierId'])
    ?? nonNegativeError(request, ['stops', 'delivery_time', 'deliveryTime', 'total_distance', 'totalDistance'], true)
}
