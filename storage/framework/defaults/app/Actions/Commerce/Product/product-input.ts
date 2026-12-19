import type { RequestInstance } from '@stacksjs/types'
import { response } from '@stacksjs/router'
import { InputValidationError, parseBooleanInput } from '@stacksjs/validation/input'
import { commerceMinorAmountError } from '../commerce-action'

function fieldError(field: string, message: string): Response {
  return response.json({ message, errors: { [field]: [message] } }, 422)
}

// Keep null (untracked stock or an inherited price) distinct from zero and omission.
function wholeNumberError(request: RequestInstance, column: string, alias: string, min: number, max: number, nullable = false): Response | undefined {
  let previous: number | null | undefined
  for (const field of [column, alias]) {
    const raw = request.get<unknown>(field)
    if (raw === undefined)
      continue
    const value = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : raw
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max || nullable && value === null) {
      if (previous !== undefined && previous !== value)
        return fieldError(column, `Conflicting values provided for ${column}.`)
      previous = value
    }
    else {
      return fieldError(field, `${field} must be a whole number between ${min} and ${max}.`)
    }
  }
}

export function inventoryError(request: RequestInstance): Response | undefined {
  return wholeNumberError(request, 'inventory_count', 'inventoryCount', 0, 2_147_483_647, true)
}

export function variantInputError(request: RequestInstance): Response | undefined {
  return inventoryError(request)
    ?? commerceMinorAmountError(request, 'price', 'Price', { required: request.get('price') != null })
    ?? wholeNumberError(request, 'compare_at_price', 'compareAtPrice', 0, Number.MAX_SAFE_INTEGER, true)
}

export function normalizeFlag(data: Record<string, unknown>, field: string): Response | undefined {
  if (!Object.hasOwn(data, field))
    return
  try {
    data[field] = parseBooleanInput(data[field], field)
  }
  catch (error) {
    if (error instanceof InputValidationError)
      return fieldError(field, error.message)
    throw error
  }
}
