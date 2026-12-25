import { defineValidator } from '@stacksjs/validation'

const HANDLE_PATTERN = /^[a-z0-9](?:[a-z0-9]|[_-](?=[a-z0-9]))*$/
const DEFAULT_MIN_LENGTH = 3
const DEFAULT_MAX_LENGTH = 30

function parsePositiveIntArg(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined || raw === '')
    return undefined

  if (!/^\d+$/.test(raw))
    throw new Error(`[validation] Handle validator ${label} must be a positive integer, got "${raw}".`)

  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 1)
    throw new Error(`[validation] Handle validator ${label} must be a positive integer, got "${raw}".`)

  return parsed
}

/**
 * Built-in URL-safe username / account handle validator (`handle: 'Handle'`,
 * `'handle'`, or `'Handle:2,24'`).
 *
 * Trims and lowercases input, then enforces lowercase ASCII letters and digits
 * with optional single `-` or `_` separators between alphanumeric characters
 * (never leading, trailing, or consecutive). Optional positional arguments set
 * minimum and maximum length (`'Handle:min,max'`, default `3..30`).
 */
export default defineValidator({
  name: 'Handle',
  description: 'URL-safe username or account handle',
  example: 'ada_lovelace',
  rule: schema => schema.string().required(),

  transform: value => value.trim().toLowerCase(),

  validate(value, { field, args }) {
    const min = parsePositiveIntArg(args[0]?.trim(), 'minimum length') ?? DEFAULT_MIN_LENGTH
    const max = parsePositiveIntArg(args[1]?.trim(), 'maximum length') ?? DEFAULT_MAX_LENGTH
    if (min > max)
      throw new Error(`[validation] Handle validator minimum length (${min}) cannot exceed maximum length (${max}).`)

    if (value.length < min)
      return `The ${field} must be at least ${min} character${min === 1 ? '' : 's'}.`

    if (value.length > max)
      return `The ${field} must be at most ${max} characters.`

    if (!HANDLE_PATTERN.test(value))
      return `The ${field} must contain only lowercase letters, numbers, and single hyphens or underscores.`

    return true
  },
})
