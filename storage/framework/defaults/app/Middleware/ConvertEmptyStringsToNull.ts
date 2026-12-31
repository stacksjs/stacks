import { config } from '@stacksjs/config'
import { Middleware } from '@stacksjs/router'

export interface ConvertEmptyStringsOptions {
  /** Field names that should retain empty strings instead of becoming `null`. */
  except?: readonly string[]
}

/**
 * Recursively convert empty strings (`''`) to `null` across objects and arrays,
 * skipping any field names listed in `except`.
 */
export function convertEmptyStringsToNull<T>(value: T, except: ReadonlySet<string> = new Set()): T {
  if (value === '')
    return null as T

  if (Array.isArray(value))
    return value.map(item => convertEmptyStringsToNull(item, except)) as T

  if (value !== null && typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null)
      return value

    const out: Record<string, unknown> = Object.create(prototype)

    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = except.has(key) ? entry : convertEmptyStringsToNull(entry, except)
    }

    return out as T
  }

  return value
}

function resolveExceptSet(extra?: readonly string[], param?: string): Set<string> {
  const configured = (config.security as { convertEmptyStrings?: { except?: string[] } } | undefined)?.convertEmptyStrings?.except ?? []
  const fromParam = param
    ? param.split(',').map(field => field.trim()).filter(Boolean)
    : []
  return new Set([
    ...configured,
    ...(extra ?? []),
    ...fromParam,
  ])
}

/**
 * Convert empty string values in parsed request input containers to `null`.
 */
export function applyConvertEmptyStringsToNull(
  request: Record<string, unknown>,
  options: ConvertEmptyStringsOptions = {},
): void {
  const except = resolveExceptSet(options.except)

  if (request.jsonBody && typeof request.jsonBody === 'object')
    request.jsonBody = convertEmptyStringsToNull(request.jsonBody, except)

  if (request.formBody && typeof request.formBody === 'object')
    request.formBody = convertEmptyStringsToNull(request.formBody, except)

  if (request.query && typeof request.query === 'object')
    request.query = convertEmptyStringsToNull(request.query, except)

  if (request._allInputCache && typeof request._allInputCache === 'object')
    request._allInputCache = convertEmptyStringsToNull(request._allInputCache, except)
}

export function createConvertEmptyStringsMiddleware(options: ConvertEmptyStringsOptions = {}) {
  return async <TRequest extends Request>(
    request: TRequest,
    next: (req: TRequest) => Promise<Response> | Response,
  ): Promise<Response> => {
    applyConvertEmptyStringsToNull(request as unknown as Record<string, unknown>, options)
    return await next(request)
  }
}

/**
 * Convert Empty Strings To Null Middleware (`convert.empty.strings`)
 *
 * Normalizes empty string form/JSON/query inputs (`''`) to `null`.
 */
export default new Middleware({
  name: 'convert.empty.strings',
  priority: 6,

  handle(request) {
    const param = request._middlewareParams?.['convert.empty.strings.to.null']
      ?? request._middlewareParams?.['convert.empty.strings']
    const except = [...resolveExceptSet(undefined, param)]
    applyConvertEmptyStringsToNull(request as unknown as Record<string, unknown>, { except })
  },
})
