import { defineValidator } from '@stacksjs/validation'

const ISO_4217_SHAPE = /^[A-Z]{3}$/

let cachedCurrencies: ReadonlySet<string> | null | undefined

function supportedCurrencySet(): ReadonlySet<string> | null {
  if (cachedCurrencies !== undefined)
    return cachedCurrencies

  const supportedValuesOf = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf

  if (typeof supportedValuesOf === 'function') {
    try {
      cachedCurrencies = new Set(supportedValuesOf('currency').map(code => code.toUpperCase()))
      return cachedCurrencies
    }
    catch {
      cachedCurrencies = null
      return null
    }
  }

  cachedCurrencies = null
  return null
}

/**
 * Built-in ISO 4217 3-letter currency code validator (`currency: 'CurrencyCode'`,
 * `'currency-code'`, or `'CurrencyCode:USD,EUR,GBP'`).
 *
 * Trims and uppercases input, validates against ISO 4217 codes via
 * `Intl.supportedValuesOf('currency')`, and optionally restricts to an explicit
 * allowlist passed as positional arguments.
 */
export default defineValidator({
  name: 'CurrencyCode',
  description: 'ISO 4217 3-letter currency code',
  example: 'USD',
  rule: schema => schema.string().required(),

  transform: value => value.trim().toUpperCase(),

  validate(value, { field, args }) {
    const supported = supportedCurrencySet()
    const allowlist: string[] = []

    for (const rawArg of args) {
      const code = rawArg.trim().toUpperCase()
      if (!code)
        continue
      if (!ISO_4217_SHAPE.test(code) || (supported && !supported.has(code)))
        throw new Error(`[validation] CurrencyCode validator received invalid ISO 4217 code "${rawArg}".`)

      allowlist.push(code)
    }

    if (!ISO_4217_SHAPE.test(value) || (supported && !supported.has(value)))
      return `The ${field} must be a valid ISO 4217 currency code.`

    if (allowlist.length > 0 && !allowlist.includes(value))
      return `The ${field} must be one of: ${allowlist.join(', ')}.`

    return true
  },
})
