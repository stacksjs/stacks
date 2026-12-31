import { defineValidator } from '@stacksjs/validation'

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const DEFAULT_MIN_LENGTH = 1
const DEFAULT_MAX_LENGTH = 120

function parsePositiveIntArg(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined || raw === '')
    return undefined
  if (!/^\d+$/.test(raw))
    throw new Error(`[validation] Slug validator ${label} must be a positive integer, got "${raw}".`)

  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 1)
    throw new Error(`[validation] Slug validator ${label} must be a positive integer, got "${raw}".`)

  return parsed
}

/**
 * Built-in URL-safe lowercase slug validator (`slug: 'Slug'`, `'slug'`, or `'Slug:2,80'`).
 *
 * Trims and lowercases the input before validating lowercase ASCII alphanumeric
 * segments separated by single hyphens. Optional positional arguments set
 * minimum and maximum length (`'Slug:min,max'`, default `1..120`).
 */
export default defineValidator({
  name: 'Slug',
  description: 'URL-safe lowercase slug',
  example: 'getting-started',
  rule: schema => schema.string().required(),

  transform: value => value.trim().toLowerCase(),

  validate(value, { field, args }) {
    const min = parsePositiveIntArg(args[0]?.trim(), 'minimum length') ?? DEFAULT_MIN_LENGTH
    const max = parsePositiveIntArg(args[1]?.trim(), 'maximum length') ?? DEFAULT_MAX_LENGTH
    if (min > max)
      throw new Error(`[validation] Slug validator minimum length (${min}) cannot exceed maximum length (${max}).`)

    if (value.length < min)
      return `The ${field} must be at least ${min} character${min === 1 ? '' : 's'}.`
    if (value.length > max)
      return `The ${field} must be at most ${max} characters.`
    if (!SLUG_PATTERN.test(value))
      return `The ${field} must contain only lowercase letters, numbers, and single hyphens.`

    return true
  },
})
