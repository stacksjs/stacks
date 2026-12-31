import { defineValidator, Rule } from '@stacksjs/validation'

/**
 * Built-in parameterized existence validator (`'Exists:table,column'` or
 * `['Exists', 'table', 'column']`).
 *
 * Note: Async database validators provide boundary/UX feedback before `handle()`
 * runs; always enforce referential integrity (foreign keys / transactional
 * checks) at the database write boundary.
 */
export default defineValidator<string | number, false>({
  name: 'Exists',
  parameterized: true,
  required: false,

  async validate(value, { field, args }) {
    const table = args[0]?.trim()
    if (!table)
      throw new Error('[validation] Exists validator requires a table argument, e.g. "Exists:users,id".')

    const column = args[1]?.trim() || field
    const result = await Rule.exists(table, column).validateAsync(value, column)

    if (!result.valid) {
      const first = Array.isArray(result.errors) ? result.errors[0]?.message : undefined
      return first || `The selected ${column} does not exist.`
    }

    return true
  },
})
