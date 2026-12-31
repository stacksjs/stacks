import process from 'node:process'

interface ParsedArgv {
  args: string[]
  options: {
    [k: string]: string | boolean | number
  }
}

const FORBIDDEN_OPTION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isLongOption(arg?: string): boolean {
  if (!arg || arg === '--')
    return false

  return arg.startsWith('--')
}

const NUMERIC_TOKEN = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

function isOptionValue(token?: string): boolean {
  return token !== undefined && (!token.startsWith('-') || NUMERIC_TOKEN.test(token))
}

function isShortOption(arg: string): boolean {
  return arg.length > 1 && arg.startsWith('-') && !arg.startsWith('--') && !NUMERIC_TOKEN.test(arg)
}

function parseValue(value: string, coerceValues = true): string | boolean | number {
  if (!coerceValues) return value
  if (value === 'true')
    return true

  if (value === 'false')
    return false

  const trimmed = value.trim()

  if (NUMERIC_TOKEN.test(trimmed)) {
    const numberValue = Number(trimmed)
    if (Number.isFinite(numberValue))
      return numberValue
  }

  return value.replace(/"/g, '')
}

function parseLongOption(
  arg: string,
  argv: string[],
  index: number,
  options: { [k: string]: string | boolean | number },
  coerceValues: boolean,
): number {
  const [key, ...parts] = arg.slice(2).split('=')
  const value = parts.length ? parts.join('=') : undefined

  if (!key || FORBIDDEN_OPTION_KEYS.has(key)) {
    if (value === undefined && isOptionValue(argv[index + 1]))
      return index + 1

    return index
  }

  if (value !== undefined) {
    options[key] = parseValue(value, coerceValues)
  }
  else if (isOptionValue(argv[index + 1])) {
    options[key] = parseValue(argv[index + 1] as string, coerceValues)
    index++
  }
  else {
    options[key] = true
  }

  return index
}

function parseShortOption(
  arg: string,
  argv: string[],
  index: number,
  options: { [k: string]: string | boolean | number },
  coerceValues: boolean,
): number {
  const [key, ...parts] = arg.slice(1).split('=')
  const value = parts.length ? parts.join('=') : undefined

  // Check if key is undefined and handle it
  if (key === undefined)
    return index

  if (value !== undefined && key !== undefined) {
    for (let j = 0; j < key.length; j++) options[key[j] as string] = parseValue(value, coerceValues)
  }
  else {
    for (let j = 0; j < key.length; j++) {
      if (j === key.length - 1 && isOptionValue(argv[index + 1])) {
        options[key[j] as string] = parseValue(argv[index + 1] as string, coerceValues)
        index++
      }
      else {
        options[key[j] as string] = true
      }
    }
  }

  return index
}

/** Set coerceValues to false when option values are identities rather than scalars. */
export function parseArgv(argv?: string[], config: { coerceValues?: boolean } = {}): ParsedArgv {
  if (argv === undefined)
    argv = process.argv.slice(2)

  const args: string[] = []
  const options: { [k: string]: string | boolean | number } = {}

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg)
      continue

    if (arg === '--') {
      args.push(...argv.slice(i + 1))
      break
    }

    if (isLongOption(arg))
      i = parseLongOption(arg, argv, i, options, config.coerceValues !== false)
    else if (isShortOption(arg))
      i = parseShortOption(arg, argv, i, options, config.coerceValues !== false)
    else args.push(arg)
  }

  return { args, options }
}

export function parseArgs(argv?: string[]): string[] {
  if (argv === undefined)
    argv = process.argv.slice(2)

  return parseArgv(argv).args
}

interface CliOptions {
  dryRun?: boolean
  quiet?: boolean
  verbose?: boolean
  [k: string]: string | boolean | number | undefined
}

export function parseOptions(options?: CliOptions): CliOptions {
  options = options || {}
  const defaults = { dryRun: false, quiet: false, verbose: false }
  const args = process.argv.slice(2)

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--')
      break

    if (arg?.startsWith('--')) {
      const raw = arg.substring(2) // remove the --
      const eqIdx = raw.indexOf('=')
      const key = eqIdx === -1 ? raw : raw.slice(0, eqIdx)
      const inlineValue = eqIdx === -1 ? undefined : raw.slice(eqIdx + 1)
      const camelCaseKey = key.replace(
        /-([a-z])/gi,
        g => (g[1] ? g[1].toUpperCase() : ''), // convert kebab-case to camelCase
      )

      if (!camelCaseKey || FORBIDDEN_OPTION_KEYS.has(camelCaseKey) || FORBIDDEN_OPTION_KEYS.has(key)) {
        if (inlineValue === undefined && isOptionValue(args[i + 1]))
          i++
        continue
      }

      if (inlineValue !== undefined) {
        options[camelCaseKey] = inlineValue === 'true'
          ? true
          : inlineValue === 'false'
            ? false
            : inlineValue
      }
      else if (isOptionValue(args[i + 1])) {
        // if the next arg exists and is not an option
        if (args?.[i + 1] === 'true' || args?.[i + 1] === 'false') {
          // if the next arg is a boolean
          options[camelCaseKey] = args[i + 1] === 'true' // set the value to the boolean
          i++
        }
        else {
          options[camelCaseKey] = args[i + 1]
          i++
        }
      }
      else {
        options[camelCaseKey] = true
      }
    }
  }

  if (Object.keys(options).length === 0)
    // if options has no keys, return an empty object
    return {}

  return { ...defaults, ...options }
}

// interface BuddyOptions {
//   dryRun?: boolean
//   verbose?: boolean
// }
/**
 * Options as argv, one entry per token, for a child process spawned without a
 * shell.
 *
 * `runAction` used to join these into one string, and `runCommand` splits a
 * string on whitespace with no shell to honour quotes. So an option value
 * with a space - `--address-line1 12 St James Sq` - reached the action as
 * `--address-line1 12` plus three stray arguments, and an action path inside a
 * directory with a space in its name was cut in two. As an array, every value
 * stays one argument whatever it contains.
 *
 * `false`, `undefined` and `null` are omitted, as they always were: several
 * actions test for a flag with `argv.includes('--fresh')`, which would read a
 * passed `--fresh false` as set. Values that are not primitives - an `env`
 * object, a stream - are runner settings, not flags, and are omitted too
 * rather than sent as `[object Object]`.
 */
export function buddyOptionArgs(options: Record<string, unknown>): string[] {
  const args: string[] = []

  for (const [key, value] of Object.entries(options)) {
    // cac reserves `--` for arguments after the option separator and some
    // callers use `_` for positional arguments. Neither is a CLI option.
    if (key === '--' || key === '_' || key === 'forwardSignals' || key === 'childReportsFailure' || value === false || value === undefined || value === null)
      continue
    if (typeof value === 'object' && !Array.isArray(value))
      continue
    if (typeof value === 'function' || typeof value === 'symbol')
      continue

    if (value === true)
      args.push(`--${key}`)
    else {
      // A separate leading dash can enable another flag or end option parsing.
      const token = String(value)
      if (token.startsWith('-'))
        args.push(`--${key}=${token}`)
      else
        args.push(`--${key}`, token)
    }
  }

  return args
}

export interface NumericOptionBounds {
  /** Option label included in error messages. */
  name: string
  /** Inclusive lower bound. */
  min?: number
  /** Inclusive upper bound. */
  max?: number
  /** Default returned when the option is omitted (`undefined`). */
  fallback?: number
}

/**
 * Parse a strict base-10 integer CLI option. Rejects empty strings, booleans,
 * floats, scientific notation, `NaN`, `Infinity`, and out-of-range values.
 */
export function parseIntOption(value: unknown, options: NumericOptionBounds): number {
  const { name, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER, fallback } = options

  if (value === undefined) {
    if (fallback !== undefined)
      return fallback

    throw new RangeError(`Missing required integer option "${name}"`)
  }

  if (typeof value === 'boolean' || value === null)
    throw new RangeError(`Option "${name}" must be an integer`)

  let parsed: number

  if (typeof value === 'number') {
    parsed = value
  }
  else if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^-?\d+$/.test(trimmed))
      throw new RangeError(`Option "${name}" must be a base-10 integer`)

    parsed = Number(trimmed)
  }
  else {
    throw new RangeError(`Option "${name}" must be an integer`)
  }

  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max)
    throw new RangeError(`Option "${name}" is out of range`)

  return parsed
}

/**
 * Parse a finite numeric CLI option. Rejects empty strings, booleans,
 * `NaN`, `Infinity`, and out-of-range values.
 */
export function parseNumberOption(value: unknown, options: NumericOptionBounds): number {
  const { name, min = -Infinity, max = Infinity, fallback } = options

  if (value === undefined) {
    if (fallback !== undefined)
      return fallback

    throw new RangeError(`Missing required numeric option "${name}"`)
  }

  if (typeof value === 'boolean' || value === null)
    throw new RangeError(`Option "${name}" must be a finite number`)

  let parsed: number

  if (typeof value === 'number') {
    parsed = value
  }
  else if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed))
      throw new RangeError(`Option "${name}" must be a finite decimal number`)

    parsed = Number(trimmed)
  }
  else {
    throw new RangeError(`Option "${name}" must be a finite number`)
  }

  if (!Number.isFinite(parsed) || parsed < min || parsed > max)
    throw new RangeError(`Option "${name}" is out of range`)

  return parsed
}

/**
 * Parse an optional strict base-10 integer CLI option. Returns `undefined` when omitted.
 */
export function parseOptionalIntOption(value: unknown, options: Omit<NumericOptionBounds, 'fallback'>): number | undefined {
  if (value === undefined)
    return undefined

  return parseIntOption(value, options)
}

/**
 * Parse an optional finite decimal CLI option. Returns `undefined` when omitted.
 */
export function parseOptionalNumberOption(value: unknown, options: Omit<NumericOptionBounds, 'fallback'>): number | undefined {
  if (value === undefined)
    return undefined

  return parseNumberOption(value, options)
}

export interface EnumOptionConfig<T extends string> {
  /** Option label included in error messages. */
  name: string
  /** Default returned when the option is omitted (`undefined`). */
  fallback?: T
}

/**
 * Parse a strict enum CLI option against an explicit allowlist of string values.
 */
export function parseEnumOption<T extends string>(
  value: unknown,
  allowed: readonly T[],
  options: EnumOptionConfig<T>,
): T {
  const { name, fallback } = options

  if (value === undefined) {
    if (fallback !== undefined)
      return fallback

    throw new RangeError(`Missing required option "${name}" (expected one of: ${allowed.join(', ')})`)
  }

  if (typeof value !== 'string' || !allowed.includes(value as T))
    throw new RangeError(`Invalid option "${name}" (expected one of: ${allowed.join(', ')})`)

  return value as T
}

export function buddyOptions(options?: string[] | Record<string, unknown>): string {
  if (Array.isArray(options)) {
    options = Array.from(new Set(options)) as string[]
    if (Array.isArray(options) && options[0] && !(options[0] as string).startsWith('-'))
      options.shift()
    return options.join(' ')
  }

  if (typeof options === 'object' && options !== null)
    return buddyOptionArgs(options).join(' ')

  return buddyOptions(process.argv.slice(2))
}
