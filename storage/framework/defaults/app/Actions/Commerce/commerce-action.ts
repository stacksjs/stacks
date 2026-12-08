import type { RequestInstance } from '@stacksjs/types'
import { positiveIdOrNull } from '@stacksjs/validation/input'
import { response } from '@stacksjs/router'

export type CommerceIdentifierResult =
  | { id: number, error?: never }
  | { id?: never, error: Response }

export function commerceIdentifier(
  request: RequestInstance,
  resource: string,
): CommerceIdentifierResult {
  const id = positiveIdOrNull(request.getParam('id'))
  if (id === null) {
    return {
      error: response.json({ message: `${resource} id must be a positive integer.` }, 422),
    }
  }
  return { id }
}

export function commerceNotFound(resource: string, id: number): Response {
  return response.json({ message: `${resource} ${id} was not found.` }, 404)
}

export interface CommerceMinorAmountOptions {
  /** Whether a missing value is an error (create) or leaves the column alone (update). */
  required?: boolean
  /** Smallest accepted amount in minor units. Defaults to 0. */
  min?: number
}

/**
 * A 422 when `request.<field>` is not an integer number of minor units.
 *
 * Money columns hold integer minor units (`1999` is $19.99), and model
 * validation only says "a number", so `19.99` used to be stored as nineteen
 * cents and 99 hundredths and then totalled as such (stacksjs/stacks#2851).
 * The dashboard converts what people type before sending it; this stops any
 * other caller writing a decimal.
 */
export function commerceMinorAmountError(
  request: RequestInstance,
  field: string,
  label: string,
  options: CommerceMinorAmountOptions = {},
): Response | undefined {
  const raw = request.get(field) as unknown
  if (raw === undefined || raw === null || raw === '') {
    if (!options.required)
      return undefined
    return minorAmountResponse(field, `${label} is required.`)
  }

  const amount = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : raw
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount))
    return minorAmountResponse(field, `${label} must be a whole number of minor units, for example 1999 for 19.99.`)

  const min = options.min ?? 0
  if (amount < min)
    return minorAmountResponse(field, `${label} must be at least ${min}.`)

  return undefined
}

function minorAmountResponse(field: string, message: string): Response {
  return response.json({ message, errors: { [field]: [message] } }, 422)
}

/**
 * Validate a money column that may arrive under either snake_case or camelCase.
 * Returns a 422 response when the value is not a safe integer >= `min`.
 */
export function commerceMinorAmountAliasError(
  request: RequestInstance,
  fields: readonly [string, ...string[]],
  label: string,
  options: CommerceMinorAmountOptions = {},
): Response | undefined {
  for (const field of fields) {
    const raw = request.get(field) as unknown
    if (raw !== undefined && raw !== null && raw !== '')
      return commerceMinorAmountError(request, field, label, options)
  }
  if (options.required)
    return minorAmountResponse(fields[0], `${label} is required.`)
  return undefined
}

const VALID_ORDER_STATUSES = new Set([
  'PENDING',
  'PREPARING',
  'PROCESSING',
  'READY',
  'SHIPPED',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'COMPLETED',
  'CANCELED',
  'CANCELLED',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
  'FAILED',
])

export function commerceOrderStatusError(request: RequestInstance): Response | undefined {
  const raw = request.get('status') as unknown
  if (raw === undefined || raw === null || raw === '')
    return undefined
  if (typeof raw !== 'string' || !VALID_ORDER_STATUSES.has(raw.trim().toUpperCase())) {
    const message = 'Order status is not a recognized status value.'
    return response.json({ message, errors: { status: [message] } }, 422)
  }
  return undefined
}

export function commerceCouponBoundsError(
  request: RequestInstance,
  existing?: Record<string, unknown> | null,
): Response | undefined {
  const rawType = (request.get('discount_type') ?? request.get('discountType') ?? existing?.discount_type) as unknown
  const incomingValue = (request.get('discount_value') ?? request.get('discountValue')) as unknown
  const rawValue = incomingValue !== undefined && incomingValue !== null && incomingValue !== ''
    ? incomingValue
    : existing?.discount_value
  const discountType = typeof rawType === 'string' ? rawType.trim().toLowerCase() : ''

  if (rawValue !== undefined && rawValue !== null && rawValue !== '') {
    const num = Number(rawValue)
    if (!Number.isFinite(num) || num < 0)
      return minorAmountResponse('discount_value', 'Discount value must be a non-negative number.')
    if (discountType === 'percentage' && num > 100)
      return minorAmountResponse('discount_value', 'Percentage discount value cannot exceed 100.')
    if (discountType === 'fixed_amount' && !Number.isSafeInteger(num))
      return minorAmountResponse('discount_value', 'Fixed discount value must be a whole number of minor units.')
  }

  const minErr = commerceMinorAmountAliasError(request, ['min_order_amount', 'minOrderAmount'], 'Minimum order amount')
  if (minErr)
    return minErr

  const maxErr = commerceMinorAmountAliasError(request, ['max_discount_amount', 'maxDiscountAmount'], 'Maximum discount amount')
  if (maxErr)
    return maxErr

  const rawStart = (request.get('start_date') ?? request.get('startDate') ?? existing?.start_date) as unknown
  const rawEnd = (request.get('end_date') ?? request.get('endDate') ?? existing?.end_date) as unknown
  if (rawStart && rawEnd) {
    const startMs = new Date(String(rawStart)).getTime()
    const endMs = new Date(String(rawEnd)).getTime()
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs < startMs)
      return minorAmountResponse('end_date', 'End date must be on or after the start date.')
  }

  return undefined
}

export const DEFAULT_INDEX_LIMIT = 100
export const MAX_INDEX_PER_PAGE = 100

export function resolveIndexPagination(
  request?: Partial<RequestInstance> | null,
  defaultPerPage = DEFAULT_INDEX_LIMIT,
): { page: number, perPage: number, offset: number } {
  const read = (key: string): unknown => {
    if (!request)
      return undefined
    if (typeof request.get === 'function')
      return request.get(key)
    try {
      const url = (request as { url?: string }).url
      return url ? new URL(url).searchParams.get(key) ?? undefined : undefined
    }
    catch {
      return undefined
    }
  }

  const rawPage = read('page')
  const rawPerPage = read('perPage') ?? read('per_page') ?? read('limit')
  const parsedPage = Number(rawPage)
  const parsedPerPage = Number(rawPerPage)

  const page = Number.isFinite(parsedPage) && parsedPage >= 1 ? Math.floor(parsedPage) : 1
  const perPage = Number.isFinite(parsedPerPage) && parsedPerPage >= 1
    ? Math.min(MAX_INDEX_PER_PAGE, Math.floor(parsedPerPage))
    : Math.min(MAX_INDEX_PER_PAGE, Math.max(1, defaultPerPage))

  return {
    page,
    perPage,
    offset: (page - 1) * perPage,
  }
}

/**
 * Bound and paginate an index result list while preserving the existing array
 * response shape. Caps `perPage` at 100 and defaults to a safe 100-row cap.
 */
export function sliceCommercePage<T>(
  request: Partial<RequestInstance> | undefined | null,
  rows: T[],
  defaultPerPage = DEFAULT_INDEX_LIMIT,
): T[] {
  if (!Array.isArray(rows))
    return rows
  const { perPage, offset } = resolveIndexPagination(request, defaultPerPage)
  return rows.slice(offset, offset + perPage)
}
