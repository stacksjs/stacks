import { defineValidator } from '@stacksjs/validation'

const E164_PATTERN = /^\+[1-9]\d{6,14}$/
const COUNTRY_CODE_PATTERN = /^[1-9]\d{0,2}$/

/**
 * Built-in E.164 international phone number validator (`phone: 'E164Phone'`,
 * `'e164-phone'`, or `'E164Phone:1,44,61'`).
 *
 * Trims whitespace and enforces canonical ITU-T E.164 format (`+` followed by
 * 7 to 15 digits with no leading zero). Optional positional arguments restrict
 * the allowed country calling codes (with or without a leading `+`).
 */
export default defineValidator({
  name: 'E164Phone',
  description: 'Canonical E.164 international phone number',
  example: '+14155552671',
  rule: schema => schema.string().required(),

  transform: value => value.trim(),

  validate(value, { field, args }) {
    const allowedCodes: string[] = []

    for (const rawArg of args) {
      const normalized = rawArg.trim().replace(/^\+/, '')
      if (!normalized)
        continue
      if (!COUNTRY_CODE_PATTERN.test(normalized))
        throw new Error(`[validation] E164Phone validator received invalid country calling code "${rawArg}".`)

      allowedCodes.push(normalized)
    }

    if (!E164_PATTERN.test(value))
      return `The ${field} must be a valid E.164 phone number (for example, +14155552671).`

    if (allowedCodes.length > 0 && !allowedCodes.some(code => value.startsWith(`+${code}`)))
      return `The ${field} must use an allowed country calling code (${allowedCodes.map(code => `+${code}`).join(', ')}).`

    return true
  },
})
