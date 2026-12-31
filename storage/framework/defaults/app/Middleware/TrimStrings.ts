import { config } from '@stacksjs/config'
import { Middleware } from '@stacksjs/router'

export const DEFAULT_TRIM_EXCEPT_FIELDS: readonly string[] = [
  'current_password',
  'password',
  'password_confirmation',
]

export interface TrimStringsOptions {
  /** Field names whose values should not be trimmed. */
  except?: readonly string[]
}

/**
 * Recursively trim string values in objects and arrays while preserving
 * fields listed in `except` (defaults to password fields).
 */
export function trimInput<T>(value: T, except: ReadonlySet<string> = new Set(DEFAULT_TRIM_EXCEPT_FIELDS)): T {
  if (typeof value === 'string')
    return value.trim() as T

  if (Array.isArray(value))
    return value.map(item => trimInput(item, except)) as T

  if (value !== null && typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null)
      return value

    const out: Record<string, unknown> = Object.create(prototype)

    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = except.has(key) ? entry : trimInput(entry, except)
    }

    return out as T
  }

  return value
}

function resolveExceptSet(extra?: readonly string[], param?: string): Set<string> {
  const configured = (config.security as { trimStrings?: { except?: string[] } } | undefined)?.trimStrings?.except ?? []
  const fromParam = param
    ? param.split(',').map(field => field.trim()).filter(Boolean)
    : []
  return new Set([
    ...DEFAULT_TRIM_EXCEPT_FIELDS,
    ...configured,
    ...(extra ?? []),
    ...fromParam,
  ])
}

/**
 * Mutate parsed request input containers in place, trimming string values
 * except for excluded fields (such as passwords).
 */
export function applyTrimStrings(request: Record<string, unknown>, options: TrimStringsOptions = {}): void {
  const except = resolveExceptSet(options.except)

  if (request.jsonBody && typeof request.jsonBody === 'object')
    request.jsonBody = trimInput(request.jsonBody, except)

  if (request.formBody && typeof request.formBody === 'object')
    request.formBody = trimInput(request.formBody, except)

  if (request.query && typeof request.query === 'object')
    request.query = trimInput(request.query, except)

  if (request._allInputCache && typeof request._allInputCache === 'object')
    request._allInputCache = trimInput(request._allInputCache, except)
}

export function createTrimStringsMiddleware(options: TrimStringsOptions = {}) {
  return async <TRequest extends Request>(
    request: TRequest,
    next: (req: TRequest) => Promise<Response> | Response,
  ): Promise<Response> => {
    applyTrimStrings(request as unknown as Record<string, unknown>, options)
    return await next(request)
  }
}

/**
 * Trim Strings Middleware (`trim.strings`)
 *
 * Strips leading and trailing whitespace from all incoming string inputs,
 * leaving password fields untouched.
 */
export default new Middleware({
  name: 'trim.strings',
  priority: 5,

  handle(request) {
    const param = request._middlewareParams?.['trim.strings']
    const except = [...resolveExceptSet(undefined, param)]
    applyTrimStrings(request as unknown as Record<string, unknown>, { except })
  },
})
