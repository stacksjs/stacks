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
