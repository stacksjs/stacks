import { defineValidator } from '@stacksjs/validation'

const IANA_TIMEZONE_SHAPE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/
const MAX_TIMEZONE_LENGTH = 64

/**
 * Built-in IANA timezone validator (`timezone: 'Timezone'` or `'timezone'`).
 *
 * Trims whitespace and validates the identifier against the runtime's ICU IANA
 * timezone database via `Intl.DateTimeFormat`.
 */
export default defineValidator({
  name: 'Timezone',
  description: 'IANA timezone identifier',
  example: 'America/New_York',
  rule: schema => schema.string().required(),

  transform: value => value.trim(),

  validate(value, { field }) {
    if (!value || value.length > MAX_TIMEZONE_LENGTH || !IANA_TIMEZONE_SHAPE.test(value))
      return `The ${field} must be a valid IANA timezone.`

    try {
      new Intl.DateTimeFormat(undefined, { timeZone: value })
      return true
    }
    catch {
      return `The ${field} must be a valid IANA timezone.`
    }
  },
})
