import { defineValidator } from '@stacksjs/validation'

function parseSafeIntArg(raw: string, label: string): number {
  if (!/^-?\d+$/.test(raw))
    throw new Error(`[validation] MinorUnits validator ${label} must be an integer, got "${raw}".`)

  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed))
    throw new Error(`[validation] MinorUnits validator ${label} must be a safe integer, got "${raw}".`)

  return parsed
}

/**
 * Built-in integer currency minor-units validator (`amount_cents: 'MinorUnits'`,
 * `'minor-units'`, `'MinorUnits:positive'`, `'MinorUnits:signed'`, or
 * `'MinorUnits:100,1000000'`).
 *
 * Enforces Stacks' integer minor-units convention (cents, never floats) by
 * rejecting non-integers, `NaN`, `Infinity`, and unsafe integers. Defaults to
 * non-negative amounts (`>= 0`).
 */
export default defineValidator({
  name: 'MinorUnits',
  description: 'Integer currency amount in minor units (cents)',
  example: 1999,
  rule: schema => schema.number().required(),

  validate(value, { field, args }) {
    let min = 0
    let max = Number.MAX_SAFE_INTEGER

    const first = args[0]?.trim().toLowerCase()
    const second = args[1]?.trim()

    if (first === 'positive') {
      min = 1
      if (second)
        max = parseSafeIntArg(second, 'maximum')
    }
    else if (first === 'signed') {
      min = -Number.MAX_SAFE_INTEGER
      if (second)
        max = parseSafeIntArg(second, 'maximum')
    }
    else {
      if (first)
        min = parseSafeIntArg(first, 'minimum')
      if (second)
        max = parseSafeIntArg(second, 'maximum')
    }

    if (min > max)
      throw new Error(`[validation] MinorUnits validator minimum (${min}) cannot exceed maximum (${max}).`)

    if (typeof value !== 'number' || !Number.isSafeInteger(value))
      return `The ${field} must be a whole integer in minor units.`

    if (value < min)
      return min === 0

        ? `The ${field} must be 0 or greater.`
        : `The ${field} must be at least ${min}.`

    if (value > max)
      return `The ${field} must be at most ${max}.`

    return true
  },
})
