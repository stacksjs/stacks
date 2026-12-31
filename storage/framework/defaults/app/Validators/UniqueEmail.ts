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
 * Built-in email uniqueness validator (`email: 'UniqueEmail'` or `'unique-email'`).
 *
 * Runs synchronous email format validation first, checks uniqueness against
 * `users.email` (or optional `UniqueEmail:table,column` args), and excludes the
 * currently signed-in user when present.
 *
 * Note: Async database validators provide boundary/UX feedback before `handle()`
 * runs; always pair them with a durable `UNIQUE` index on `users.email`.
 */
export default defineValidator<string>({
  name: 'UniqueEmail',
  rule: schema => schema.string().email().required(),

  async validate(value, { request, args }) {
    const table = args[0]?.trim() || 'users'
    const column = args[1]?.trim() || 'email'
    const normalized = value.trim().toLowerCase()
    const rule = Rule.unique(table, column)

    const currentUserId = await resolveCurrentUserId(request)
    if (currentUserId !== undefined)
      rule.ignore(currentUserId, 'id')

    const result = await rule.validateAsync(normalized, column)
    if (!result.valid)
      return 'An account with this email already exists.'

    return true
  },
})
