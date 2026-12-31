import { defineValidator, Rule } from '@stacksjs/validation'

async function resolveCurrentUserId(request: unknown): Promise<string | number | undefined> {
  if (!request || typeof request !== 'object')
    return undefined

  const rawUser = (request as { user?: unknown }).user
  const resolved = typeof rawUser === 'function'
    ? await (rawUser as () => unknown).call(request)
    : rawUser

  if (resolved && typeof resolved === 'object' && 'id' in resolved) {
    const id = (resolved as { id?: unknown }).id
    if (typeof id === 'string' || typeof id === 'number')
      return id
  }

  return undefined
}

/**
 * Built-in parameterized uniqueness validator (`'Unique:table,column[,ignore][,idColumn]'`
 * or `['Unique', 'table', 'column']`).
 *
 * `ignore` supports:
 * - `'self'` / `'auth'` to exclude the currently authenticated user's `id`
 * - `'param:<key>'` to exclude `request.params[<key>]`
 * - a literal record ID
 *
 * Note: Async database validators provide boundary/UX feedback before `handle()`
 * runs; always pair them with a durable `UNIQUE` database constraint at write time.
 */
export default defineValidator<string, false>({
  name: 'Unique',
  parameterized: true,
  required: false,

  async validate(value, { field, request, args }) {
    const table = args[0]?.trim()
    if (!table)
      throw new Error('[validation] Unique validator requires a table argument, e.g. "Unique:users,email".')

    const column = args[1]?.trim() || field
    const rule = Rule.unique(table, column)

    const ignoreArg = args[2]?.trim()
    const idColumn = args[3]?.trim() || 'id'

    if (ignoreArg) {
      let ignoreId: unknown

      if (ignoreArg === 'self' || ignoreArg === 'auth') {
        ignoreId = await resolveCurrentUserId(request)
      }
      else if (ignoreArg.startsWith('param:')) {
        const paramName = ignoreArg.slice('param:'.length).trim()
        ignoreId = paramName ? request?.params?.[paramName] : undefined
      }
      else {
        ignoreId = ignoreArg
      }

      if (ignoreId !== undefined && ignoreId !== null && ignoreId !== '')
        rule.ignore(ignoreId, idColumn)
    }

    const result = await rule.validateAsync(value, column)

    if (!result.valid) {
      const first = Array.isArray(result.errors) ? result.errors[0]?.message : undefined
      return first || `The ${column} has already been taken.`
    }

    return true
  },
})
