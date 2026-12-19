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
  rejectEmpty?: boolean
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
    return commerceFieldError(field, `${label} is required.`)
  }

  const amount = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : raw
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount))
    return commerceFieldError(field, `${label} must be a whole number of minor units, for example 1999 for 19.99.`)

  const min = options.min ?? 0
  if (amount < min)
    return commerceFieldError(field, `${label} must be at least ${min}.`)

  return undefined
}

function commerceFieldError(field: string, message: string): Response {
  return response.json({ message, errors: { [field]: [message] } }, 422)
}

/**
 * Validate a money column that may arrive under either snake_case or camelCase.
 * Validates EVERY supplied alias and rejects conflicting values with 422 so
 * callers cannot bypass validation by pairing a valid snake_case field with an
 * invalid camelCase alias that later overwrites it during key normalization.
 */
export function commerceMinorAmountAliasError(
  request: RequestInstance,
  fields: readonly [string, ...string[]],
  label: string,
  options: CommerceMinorAmountOptions = {},
): Response | undefined {
  let seenValue: number | undefined
  for (const field of fields) {
    const raw = request.get(field) as unknown
    if (raw === undefined)
      continue
    if (raw === null || raw === '') {
      if (options.rejectEmpty)
        return commerceFieldError(field, `${label} cannot be empty.`)
      continue
    }
    const err = commerceMinorAmountError(request, field, label, options)
    if (err)
      return err
    const numeric = Number(raw)
    if (seenValue !== undefined && seenValue !== numeric)
      return commerceFieldError(fields[0], `Conflicting values provided for ${label}.`)
    seenValue = numeric
  }
  if (seenValue === undefined && options.required)
    return commerceFieldError(fields[0], `${label} is required.`)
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
  if (raw === undefined)
    return undefined
  if (typeof raw !== 'string' || !VALID_ORDER_STATUSES.has(raw.trim().toUpperCase())) {
    const message = 'Order status is not a recognized status value.'
    return response.json({ message, errors: { status: [message] } }, 422)
  }
  return undefined
}

function resolveAliasedValue(
  request: RequestInstance,
  fields: readonly [string, ...string[]],
  label: string,
): { value: unknown, error?: Response } {
  let seen = false
  let resolved: unknown
  for (const field of fields) {
    const raw = request.get(field) as unknown
    if (raw === undefined || raw === null || raw === '')
      continue
    if (seen && String(resolved) !== String(raw))
      return { value: undefined, error: commerceFieldError(fields[0], `Conflicting values provided for ${label}.`) }
    seen = true
    resolved = raw
  }
  return { value: seen ? resolved : undefined }
}

export function commerceCouponBoundsError(
  request: RequestInstance,
  existing?: Record<string, unknown> | null,
): Response | undefined {
  const typeAlias = resolveAliasedValue(request, ['discount_type', 'discountType'], 'Discount type')
  if (typeAlias.error)
    return typeAlias.error
  const valueAlias = resolveAliasedValue(request, ['discount_value', 'discountValue'], 'Discount value')
  if (valueAlias.error)
    return valueAlias.error

  const rawType = typeAlias.value ?? existing?.discount_type
  const rawValue = valueAlias.value !== undefined ? valueAlias.value : existing?.discount_value
  const discountType = typeof rawType === 'string' ? rawType.trim().toLowerCase() : ''

  if (rawValue !== undefined && rawValue !== null && rawValue !== '') {
    const num = Number(rawValue)
    if (!Number.isFinite(num) || num < 0)
      return commerceFieldError('discount_value', 'Discount value must be a non-negative number.')
    if (discountType === 'percentage' && num > 100)
      return commerceFieldError('discount_value', 'Percentage discount value cannot exceed 100.')
    if (discountType === 'fixed_amount' && !Number.isSafeInteger(num))
      return commerceFieldError('discount_value', 'Fixed discount value must be a whole number of minor units.')
  }

  const minErr = commerceMinorAmountAliasError(request, ['min_order_amount', 'minOrderAmount'], 'Minimum order amount')
  if (minErr)
    return minErr

  const maxErr = commerceMinorAmountAliasError(request, ['max_discount_amount', 'maxDiscountAmount'], 'Maximum discount amount')
  if (maxErr)
    return maxErr

  const startAlias = resolveAliasedValue(request, ['start_date', 'startDate'], 'Start date')
  if (startAlias.error)
    return startAlias.error
  const endAlias = resolveAliasedValue(request, ['end_date', 'endDate'], 'End date')
  if (endAlias.error)
    return endAlias.error

  const rawStart = startAlias.value ?? existing?.start_date
  const rawEnd = endAlias.value ?? existing?.end_date
  if (rawStart && rawEnd) {
    const startMs = new Date(String(rawStart)).getTime()
    const endMs = new Date(String(rawEnd)).getTime()
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs < startMs)
      return commerceFieldError('end_date', 'End date must be on or after the start date.')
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

/** Only recordRefund can update the refund amount and corresponding status together. */
export function commercePaymentError(request: RequestInstance): Response | undefined {
  const status = request.get('status')
  if (status === 'refunded' || status === 'partiallyRefunded' || request.get('refund_amount') !== undefined || request.get('refundAmount') !== undefined)
    return commerceFieldError('refund_amount', 'Record refunds through the payment refund endpoint.')
}

/** Check both spellings before toSnakeCaseKeys collapses them into a single column. */
export function commerceAliasError(request: RequestInstance, fields: string[], ids: string[] = []): Response | undefined {
  for (const column of [...fields, ...ids]) {
    const alias = column.replace(/_([a-z])/g, match => match.slice(1).toUpperCase())
    const left = request.get<unknown>(column)
    const right = request.get<unknown>(alias)
    const isId = ids.includes(column)
    if (isId && [left, right].some(value => value != null && positiveIdOrNull(value) === null))
      return commerceFieldError(column, `${column} must be a positive integer.`)

    if (left === undefined || right === undefined || left === right)
      continue
    if (isId && left !== null && right !== null && positiveIdOrNull(left) === positiveIdOrNull(right))
      continue
    return commerceFieldError(column, `Conflicting values provided for ${column}.`)
  }
}

export function normalizeCommerceCurrency(data: Record<string, unknown>): Response | undefined {
  if (data.currency === undefined)
    return
  if (typeof data.currency !== 'string' || !/^[a-z]{3}$/i.test(data.currency.trim()))
    return commerceFieldError('currency', 'Currency must be a three-letter code.')
  data.currency = data.currency.trim().toUpperCase()
}

export function normalizeOrderFields(data: Record<string, unknown>): Response | undefined {
  if (typeof data.status === 'string') {
    const status = data.status.trim().toUpperCase()
    data.status = status === 'CANCELED' ? 'CANCELLED' : status
  }
  return normalizeCommerceCurrency(data)
}

export function commerceOrderError(request: RequestInstance, creating: boolean): Response | undefined {
  return commerceOrderStatusError(request)
    ?? commerceMinorAmountAliasError(request, ['total_amount', 'totalAmount'], 'Total amount', { rejectEmpty: true, required: creating })
    ?? commerceMinorAmountAliasError(request, ['tax_amount', 'taxAmount'], 'Tax amount', { rejectEmpty: true })
    ?? commerceMinorAmountAliasError(request, ['discount_amount', 'discountAmount'], 'Discount amount', { rejectEmpty: true })
    ?? commerceMinorAmountAliasError(request, ['delivery_fee', 'deliveryFee'], 'Delivery fee', { rejectEmpty: true })
    ?? commerceMinorAmountAliasError(request, ['tip_amount', 'tipAmount'], 'Tip amount', { rejectEmpty: true })
    ?? commerceAliasError(request, [
      'order_type', 'delivery_address', 'special_instructions', 'estimated_delivery_time',
      'delivery_latitude', 'delivery_longitude', 'applied_coupon_id',
    ], ['customer_id', 'coupon_id'])
}

/** A comment, a title or a rating alone is a complete review. */
export function commerceReviewError(data: { rating?: unknown, title?: unknown, content?: unknown }): Response | undefined {
  const written = [data.title, data.content].some(value => typeof value === 'string' && value.trim())
  if (!written && (data.rating == null || data.rating === ''))
    return commerceFieldError('rating', 'Enter a rating or write a review.')
}

export function commerceReceiptError(request: RequestInstance): Response | undefined {
  const pages = request.get<unknown>('pages')
  if (pages !== undefined && pages !== 0 && pages !== '0') {
    const count = positiveIdOrNull(pages)
    if (count === null || count > 50)
      return commerceFieldError('pages', 'Pages must be a whole number from 0 to 50.')
  }
  return commerceAliasError(request, [], ['print_device_id'])
}
