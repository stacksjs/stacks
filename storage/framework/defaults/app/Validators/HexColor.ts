import { defineValidator } from '@stacksjs/validation'

const HEX_SHORT_OR_LONG = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/
const HEX_LONG_ONLY = /^#[0-9a-f]{6}$/
const HEX_WITH_ALPHA = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/
const HEX_LONG_WITH_ALPHA = /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/
const ALLOWED_FLAGS = new Set(['6', 'long', 'alpha'])

/**
 * Built-in CSS hex color validator (`color: 'HexColor'`, `'hex-color'`,
 * `'HexColor:6'`, `'HexColor:alpha'`, or `'HexColor:long,alpha'`).
 *
 * Trims and lowercases input, then validates `#RGB` or `#RRGGBB` by default.
 * Pass `'6'`/`'long'` to require full 6-digit hex values and `'alpha'` to also
 * accept alpha-channel hex values (`#RGBA` / `#RRGGBBAA`).
 */
export default defineValidator({
  name: 'HexColor',
  description: 'CSS hexadecimal color',
  example: '#3b82f6',
  rule: schema => schema.string().required(),

  transform: value => value.trim().toLowerCase(),

  validate(value, { field, args }) {
    let longOnly = false
    let allowAlpha = false

    for (const rawArg of args) {
      const flag = rawArg.trim().toLowerCase()
      if (!flag)
        continue

      if (!ALLOWED_FLAGS.has(flag))
        throw new Error(`[validation] HexColor validator received unknown option "${rawArg}". Allowed options: 6, long, alpha.`)

      if (flag === '6' || flag === 'long')
        longOnly = true
      else if (flag === 'alpha')
        allowAlpha = true
    }

    const pattern = longOnly
      ? (allowAlpha ? HEX_LONG_WITH_ALPHA : HEX_LONG_ONLY)
      : (allowAlpha ? HEX_WITH_ALPHA : HEX_SHORT_OR_LONG)

    if (!pattern.test(value)) {
      if (longOnly && !allowAlpha)
        return `The ${field} must be a 6-digit hex color (for example, #3b82f6).`

      return `The ${field} must be a valid hex color (for example, #3b82f6).`
    }

    return true
  },
})
