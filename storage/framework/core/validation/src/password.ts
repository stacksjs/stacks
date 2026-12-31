/**
 * Password strength & HaveIBeenPwned k-anonymity `uncompromised()` rule builder.
 *
 * @example
 * ```ts
 * Password.min(10).letters().mixedCase().numbers().symbols().uncompromised()
 * Password.defaults(() => Password.min(12).mixedCase().numbers().symbols())
 * Password.default()
 * ```
 */

import type { RequiredMarker, ValidationResult, ValidationRule, Validator } from '@stacksjs/ts-validation'

export type UncompromisedVerifier = (password: string, threshold: number) => boolean | Promise<boolean>
export type HibpRangeFetcher = (prefix: string) => Promise<string>

const HTTP_INTERCEPTOR_SYMBOL = Symbol.for('stacks.http.interceptor')

interface SharedHttpInterceptor {
  isActive: () => boolean
  handle: (request: Request) => Promise<Response | null>
}

async function sha1HexUpper(input: string): Promise<string> {
  if (typeof Bun !== 'undefined' && typeof Bun.CryptoHasher === 'function') {
    return new Bun.CryptoHasher('sha1').update(input).digest('hex').toUpperCase()
  }

  const data = new TextEncoder().encode(input)
  const digest = await crypto.subtle.digest('SHA-1', data)
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('').toUpperCase()
}

async function defaultHibpRangeFetcher(prefix: string): Promise<string> {
  const url = `https://api.pwnedpasswords.com/range/${prefix}`
  const request = new Request(url, {
    method: 'GET',
    headers: { 'Add-Padding': 'true' },
  })

  const interceptor = (globalThis as Record<PropertyKey, unknown>)[HTTP_INTERCEPTOR_SYMBOL] as SharedHttpInterceptor | undefined

  if (interceptor && typeof interceptor.isActive === 'function' && interceptor.isActive()) {
    const intercepted = await interceptor.handle(request)

    if (intercepted) {
      if (!intercepted.ok)
        throw new Error(`HIBP range request failed with status ${intercepted.status}`)

      return await intercepted.text()
    }
  }

  const response = await fetch(request, { signal: AbortSignal.timeout(10_000) })
  if (!response.ok)
    throw new Error(`HIBP range request failed with status ${response.status}`)

  return await response.text()
}

/**
 * Check a password against the HaveIBeenPwned k-anonymity range API.
 * Only the first 5 characters of the SHA-1 hash are ever transmitted.
 * Returns `true` when the password is safe (breach count <= threshold).
 */
export async function checkHibpUncompromised(
  password: string,
  threshold = 0,
  rangeFetcher: HibpRangeFetcher = defaultHibpRangeFetcher,
): Promise<boolean> {
  if (!Number.isInteger(threshold) || threshold < 0)
    throw new RangeError('Password uncompromised threshold must be a non-negative integer')

  const fullHash = await sha1HexUpper(password)
  const prefix = fullHash.slice(0, 5)
  const suffix = fullHash.slice(5)

  const body = await rangeFetcher(prefix)
  const lines = body.split(/\r?\n/)

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed)
      continue

    const colon = trimmed.indexOf(':')
    if (colon === -1)
      continue

    const lineSuffix = trimmed.slice(0, colon).toUpperCase()

    if (lineSuffix === suffix) {
      const count = Number.parseInt(trimmed.slice(colon + 1), 10)
      if (Number.isFinite(count) && count > threshold)
        return false

      return true
    }
  }

  return true
}

let defaultBuilder: (() => Password) | null = null
let customVerifier: UncompromisedVerifier | null = null
let customRangeFetcher: HibpRangeFetcher | null = null

export class Password implements Validator<string> {
  readonly name = 'password'
  isRequired: boolean = true
  private _minLength?: number
  private _maxLength?: number
  private _requireLetters = false
  private _requireMixedCase = false
  private _requireNumbers = false
  private _requireSymbols = false
  private _uncompromised = false
  private _uncompromisedThreshold = 0
  private _uncompromisedStrict = false
  private _customMessages: Record<string, string> = {}
  private readonly rules: ValidationRule<string>[] = []

  static min(length: number): Password {
    return new Password().min(length)
  }

  static max(length: number): Password {
    return new Password().max(length)
  }

  static letters(): Password {
    return new Password().letters()
  }

  static mixedCase(): Password {
    return new Password().mixedCase()
  }

  static numbers(): Password {
    return new Password().numbers()
  }

  static symbols(): Password {
    return new Password().symbols()
  }

  static uncompromised(threshold = 0, options: { strict?: boolean } = {}): Password {
    return new Password().uncompromised(threshold, options)
  }

  static defaults(callback: () => Password): void {
    defaultBuilder = callback
  }

  static default(): Password {
    return defaultBuilder ? defaultBuilder() : Password.min(8)
  }

  static resetDefaults(): void {
    defaultBuilder = null
  }

  static useUncompromisedVerifier(verifier: UncompromisedVerifier | null): void {
    customVerifier = verifier
  }

  static useRangeFetcher(fetcher: HibpRangeFetcher | null): void {
    customRangeFetcher = fetcher
  }

  min(length: number): this {
    if (!Number.isInteger(length) || length < 0)
      throw new RangeError('Password min length must be a non-negative integer')

    this._minLength = length
    return this
  }

  max(length: number): this {
    if (!Number.isInteger(length) || length < 0)
      throw new RangeError('Password max length must be a non-negative integer')

    this._maxLength = length
    return this
  }

  letters(): this {
    this._requireLetters = true
    return this
  }

  mixedCase(): this {
    this._requireMixedCase = true
    return this
  }

  numbers(): this {
    this._requireNumbers = true
    return this
  }

  symbols(): this {
    this._requireSymbols = true
    return this
  }

  /**
   * Refuse a password seen in a data breach more than `threshold` times.
   *
   * When the breach service cannot be reached the password is accepted and a
   * warning logged: somebody else's outage should not stop every sign-up and
   * password reset. `{ strict: true }` lets that failure through instead.
   */
  uncompromised(threshold = 0, options: { strict?: boolean } = {}): this {
    if (!Number.isInteger(threshold) || threshold < 0)
      throw new RangeError('Password uncompromised threshold must be a non-negative integer')

    this._uncompromised = true
    this._uncompromisedThreshold = threshold
    this._uncompromisedStrict = options.strict === true
    return this
  }

  required(): this & RequiredMarker {
    this.isRequired = true
    return this as this & RequiredMarker
  }

  optional(): this {
    this.isRequired = false
    return this
  }

  messages(custom: Record<string, string>): this {
    this._customMessages = { ...this._customMessages, ...custom }
    return this
  }

  getRules(): ValidationRule<string>[] {
    return this.rules
  }

  test(value: string): boolean {
    return this.validate(value).valid
  }

  validate(value: unknown): ValidationResult {
    const empty = value === undefined || value === null || value === ''
    if (!this.isRequired && empty)
      return { valid: true, errors: [] }

    if (this.isRequired && empty) {
      return {
        valid: false,
        errors: [{ message: this._customMessages.required ?? 'The password field is required.', rule: 'required' } as { message: string }],
      }
    }

    if (typeof value !== 'string') {
      return {
        valid: false,
        errors: [{ message: this._customMessages.string ?? 'The password must be a string.', rule: 'string' } as { message: string }],
      }
    }

    const errors: Array<{ message: string, rule: string }> = []

    const charLength = [...value].length

    if (this._minLength !== undefined && charLength < this._minLength) {
      errors.push({
        message: this._customMessages.min ?? `The password must be at least ${this._minLength} characters.`,
        rule: 'min',
      })
    }

    if (this._maxLength !== undefined && charLength > this._maxLength) {
      errors.push({
        message: this._customMessages.max ?? `The password must not be greater than ${this._maxLength} characters.`,
        rule: 'max',
      })
    }

    if (this._requireLetters && !/\p{L}/u.test(value)) {
      errors.push({
        message: this._customMessages.letters ?? 'The password must contain at least one letter.',
        rule: 'letters',
      })
    }

    if (this._requireMixedCase && (!/\p{Lu}/u.test(value) || !/\p{Ll}/u.test(value))) {
      errors.push({
        message: this._customMessages.mixedCase ?? 'The password must contain at least one uppercase and one lowercase letter.',
        rule: 'mixedCase',
      })
    }

    if (this._requireNumbers && !/\p{N}/u.test(value)) {
      errors.push({
        message: this._customMessages.numbers ?? 'The password must contain at least one number.',
        rule: 'numbers',
      })
    }

    if (this._requireSymbols && !/[^\p{L}\p{N}\s]/u.test(value)) {
      errors.push({
        message: this._customMessages.symbols ?? 'The password must contain at least one symbol.',
        rule: 'symbols',
      })
    }

    if (errors.length > 0)
      return { valid: false, errors }

    return { valid: true, errors: [] }
  }

  async validateAsync(value: unknown): Promise<ValidationResult> {
    if (!this._uncompromised)
      return { valid: true, errors: [] }

    if (typeof value !== 'string' || value.length === 0)
      return { valid: true, errors: [] }

    let isSafe: boolean

    try {
      isSafe = customVerifier
        ? await customVerifier(value, this._uncompromisedThreshold)
        : await checkHibpUncompromised(value, this._uncompromisedThreshold, customRangeFetcher ?? defaultHibpRangeFetcher)
    }
    catch (error) {
      // An app's own verifier decides for itself what a failure means.
      if (this._uncompromisedStrict || customVerifier)
        throw error

      console.warn(`[validation] The breached-password check failed (${error instanceof Error ? error.message : String(error)}). The password was accepted without it.`)
      return { valid: true, errors: [] }
    }

    if (!isSafe) {
      return {
        valid: false,
        errors: [{
          message: this._customMessages.uncompromised ?? 'The given password has appeared in a data leak. Please choose a different password.',
          rule: 'uncompromised',
        } as { message: string }],
      }
    }

    return { valid: true, errors: [] }
  }
}
