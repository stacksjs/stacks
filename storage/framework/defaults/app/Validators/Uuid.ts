import { defineValidator } from '@stacksjs/validation'

const ANY_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/**
 * Built-in RFC 4122 / RFC 9562 UUID validator (`id: 'Uuid'`, `'uuid'`,
 * `'Uuid:4'`, or `'Uuid:7'`).
 *
 * Trims and lowercases the input before verifying canonical UUID structure and
 * variant bits. Pass a single version argument (`1`-`8`) to pin a specific UUID
 * version.
 */
export default defineValidator({
  name: 'Uuid',
  description: 'Canonical RFC 4122/9562 UUID',
  example: '550e8400-e29b-41d4-a716-446655440000',
  rule: schema => schema.string().required(),

  transform: value => value.trim().toLowerCase(),

  validate(value, { field, args }) {
    const versionArg = args[0]?.trim()

    if (versionArg) {
      if (!/^[1-8]$/.test(versionArg))
        throw new Error(`[validation] Uuid validator version must be an integer between 1 and 8, got "${versionArg}".`)

      const versionPattern = new RegExp(`^[0-9a-f]{8}-[0-9a-f]{4}-${versionArg}[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
      if (!versionPattern.test(value))
        return `The ${field} must be a valid UUIDv${versionArg}.`

      return true
    }

    if (!ANY_UUID_PATTERN.test(value))
      return `The ${field} must be a valid UUID.`

    return true
  },
})
