import type { EnvKey, StacksEnv } from './types'
import p from 'node:process'
import { projectPath } from '@stacksjs/path/project'
import fs from 'node:fs'
import { inlineCommentIndex } from './inline-comment'
import { isDeclaredNumericEnvKey, isDeclaredStringEnvKey, NUMERIC_ENV_SUFFIXES } from './numeric-keys'
import { envEnum } from './types'

type DecryptionRuntime = Pick<typeof import('./plugin'), 'activeEnvName' | 'decryptEnvValue'>

let decryptionRuntime: DecryptionRuntime | undefined

function getDecryptionRuntime(): DecryptionRuntime {
  // `require()` is intentional here. Bun recognizes it as a synchronous lazy
  // dependency and either inlines it behind a lazy initializer or emits a
  // synchronous split chunk. `import.meta.require()` is not recognized by the
  // bundler and would leave a broken relative lookup in downstream bundles.
  // eslint-disable-next-line ts/no-require-imports
  decryptionRuntime ||= require('./plugin') as DecryptionRuntime
  return decryptionRuntime
}

// Report an undecryptable key once across module instances, not on every read in the hot path.
const WARNED_UNDECRYPTABLE_KEY = Symbol.for('stacks.env.warnedUndecryptable')
const warnedUndecryptable: Set<string> = ((globalThis as Record<symbol, unknown>)[WARNED_UNDECRYPTABLE_KEY] as Set<string> | undefined) ?? (() => {
  const set = new Set<string>()
  ;(globalThis as Record<symbol, unknown>)[WARNED_UNDECRYPTABLE_KEY] = set
  return set
})()

function warnUndecryptable(key: string): void {
  if (warnedUndecryptable.has(key))
    return

  warnedUndecryptable.add(key)

  const preWarned = p.env.__STACKS_ENV_SKIPPED_KEYS__
  if (preWarned && preWarned.split(',').includes(key))
    return

  // Name the environment whose key was looked for. "No usable private key" on
  // its own sends people to check a key that is present and correct, when the
  // real answer is that the wrong environment was asked for.
  const envName = getDecryptionRuntime().activeEnvName()
  // eslint-disable-next-line no-console
  console.warn(`[env] warning: "${key}" is encrypted but no usable private key was found for the "${envName}" environment; falling back to its default. Set DOTENV_PRIVATE_KEY_${envName.toUpperCase()} or ship .env.keys.`)
}

const handler: ProxyHandler<StacksEnv> = {
  get: (target: StacksEnv, key: string | symbol) => {
    if (typeof key !== 'string')
      return Reflect.get(target, key, target)
    /*
     * The proxy is handed whatever key was read, so it indexes dynamically -
     * which `StacksEnv` no longer allows, because the catch-all index signature
     * that used to permit it also made `env.GITHUB_CLEINT_ID` a valid read.
     * The dynamic view belongs in the implementation of the proxy, which is
     * here, rather than in the type every caller sees.
     */
    const bag = target as unknown as Record<string, string | number | boolean | undefined>
    let value = bag[key]

    // Decrypt dotenvx-style ciphertext (`encrypted:` / `enc:`) on read. The
    // preloader's autoLoadEnv bulk-decrypts into process.env at boot, but fast
    // CLI commands skip the preloader and config/app code can read env before
    // (or without) it — so any ciphertext reaching here is decrypted lazily so
    // the config proxy and every other consumer sees plaintext, not
    // `encrypted:...`. The plaintext is written back to process.env so it's a
    // one-time cost and direct process.env readers benefit too. With no usable
    // key the value is useless to everyone, so it's scrubbed to `undefined` and
    // config falls back to its default — the same resolution the preloader does.
    if (typeof value === 'string' && (value.startsWith('encrypted:') || value.startsWith('enc:'))) {
      const decrypted = getDecryptionRuntime().decryptEnvValue(value)

      if (decrypted === undefined) {
        warnUndecryptable(key)
        delete bag[key]
        return undefined
      }

      bag[key] = decrypted
      value = decrypted
    }

    // A variable declared as a number - in the framework's types or with
    // `schema.number()` in the app's config/env.ts - is one, zero and
    // decimals included (see numeric-keys.ts). Check the value first: asking
    // about the declaration loads the app's config/env.ts, which imports the
    // full env root, and a value like `sqlite` can never be a number anyway.
    if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim()) && isDeclaredNumericEnvKey(key))
      return Number(value)

    // Otherwise only names that are clearly numeric settings. IDs and codes
    // stay strings, and so does anything with a leading zero, which a number
    // would lose - except a plain `0`, which is a setting, not a code.
    if (typeof value === 'string' && /^\d+$/.test(value) && (value === '0' || !value.startsWith('0')) && NUMERIC_ENV_SUFFIXES.some(s => key.endsWith(s)) && !isDeclaredStringEnvKey(key))
      return Number(value)

    // If the string value looks like a boolean, coerce it. Use a case-
    // insensitive match so common variants like "TRUE" / "False" / "true"
    // all behave the same — earlier behavior coerced "true" but left
    // "TRUE" as the literal string "TRUE", which is truthy and silently
    // broke `if (env.SOMETHING) {}` flips on case-sensitive shells.
    // A variable the app declares with `schema.string()` keeps its text.
    if (typeof value === 'string') {
      const lower = value.toLowerCase()
      if ((lower === 'true' || lower === 'false') && !isDeclaredStringEnvKey(key))
        return lower === 'true'
    }

    return value
  },
  set: (target: StacksEnv, key: string, value: unknown) => {
    // An environment variable holds a string or nothing. Writing `undefined`
    // or `null` (restoring a saved value that was never set, say) unsets it;
    // the environment would otherwise store the string "undefined", which is
    // truthy and is passed on to every child process spawned with it.
    if (value === undefined || value === null)
      return Reflect.deleteProperty(target, key)
    // Bun 1.4.1 rejects the partial property descriptor produced when the
    // proxy's default [[Set]] path forwards a write to Bun.env. Using the
    // environment object as the receiver preserves its native assignment
    // semantics while keeping the typed proxy writable.
    return Reflect.set(target, key, value, target)
  },
  deleteProperty: (target: StacksEnv, key: string) => Reflect.deleteProperty(target, key),
}

export function process(): StacksEnv {
  return typeof Bun !== 'undefined' ? (Bun.env as unknown as StacksEnv) : (p.env as unknown as StacksEnv)
}

export const env: StacksEnv = new Proxy(process(), handler)

// eslint-disable-next-line pickier/no-unused-vars
export function writeEnv(key: EnvKey, value: string, options?: { path: string }): void {
  if (!key || /[\r\n=\0]/.test(String(key)))
    throw new TypeError(`Invalid environment variable name: ${JSON.stringify(key)}`)

  const envPath = options?.path || projectPath('.env')
  const env = fs.readFileSync(envPath, 'utf-8')

  // Quote value if it contains spaces, quotes, newlines, or special characters.
  // Escape `$` as `\$` inside double quotes so `$2b$...` / `$VAR` values survive reload verbatim.
  const needsQuoting = /[\s"'#$\\]/.test(value)
  const quotedValue = needsQuoting
    ? `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"`
    : value

  // The parser uses the last assignment, including exported declarations.
  const lines = env.split(/(?<=\n)/)

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    const equals = line.indexOf('=')
    if (equals < 0 || line.slice(0, equals).trim().replace(/^export\s+/, '') !== key)
      continue

    const raw = line.slice(equals + 1)
    const comment = inlineCommentIndex(raw)
    const prefix = line.slice(0, equals + 1)
    const spacing = raw.slice(0, comment < 0 ? undefined : comment).match(/^[ \t]*/)?.[0] ?? ''
    const suffix = comment < 0 ? raw.match(/\r?\n$/)?.[0] ?? '' : raw.slice(comment)
    lines[i] = prefix + spacing + quotedValue + suffix
    fs.writeFileSync(envPath, lines.join(''))
    return
  }

  const newline = env.includes('\r\n') ? '\r\n' : '\n'
  const separator = env && !env.endsWith('\n') ? newline : ''
  fs.writeFileSync(envPath, env + separator + key + '=' + quotedValue + (env.endsWith('\n') ? newline : ''))
}

/**
 * Validate environment variables against the envEnum constraints.
 * Returns an array of validation error messages (empty if all valid).
 */
export function validateEnv(envProxy: StacksEnv = env): string[] {
  const errors: string[] = []

  // Validating every declared key, so the read is dynamic by nature - see the
  // note on the proxy handler above.
  const bag = envProxy as unknown as Record<string, string | number | boolean | undefined>

  for (const [key, allowedValues] of Object.entries(envEnum) as Array<[string, readonly string[]]>) {
    const value = bag[key]

    if (value !== undefined && value !== '' && !allowedValues.includes(String(value))) {
      errors.push(`${key}="${value}" is not valid. Allowed values: ${allowedValues.join(', ')}`)
    }
  }

  return errors
}

/**
 * `StacksEnv` narrowed so every statically named key passed to
 * {@link requireEnv} is non-undefined. Falls back to `StacksEnv` when given a
 * dynamic `string[]`.
 */
export type RequiredEnv<K extends string> =
  string extends K
    ? StacksEnv
    : StacksEnv & {
        [P in K]: P extends keyof StacksEnv
          ? Exclude<StacksEnv[P], undefined>
          : string
      }

/**
 * Assert that every key in `keys` is set on `process.env` (non-empty).
 *
 * Use this at boot to fail fast on misconfigured environments —
 * `requireEnv(['APP_KEY', 'STRIPE_SECRET'])` throws a single error
 * listing every missing key, which is much friendlier than "your
 * Stripe API key is empty" mid-checkout. Returns the env proxy narrowed
 * with those keys guaranteed non-undefined: `const envOk = requireEnv([...])`.
 */
// eslint-disable-next-line ts/no-empty-object-type
export function requireEnv<const Keys extends ReadonlyArray<EnvKey | (string & {})>>(
  keys: Keys,
  envProxy: StacksEnv = env,
): RequiredEnv<Keys[number]> {
  const missing: string[] = []
  const bag = envProxy as unknown as Record<string, string | number | boolean | undefined>

  for (const key of keys) {
    const value = bag[key]
    if (value === undefined || value === '' || value === null || typeof value === 'function') missing.push(key)
  }

  if (missing.length > 0) {
    throw new Error(`[env] Missing required environment variable(s): ${missing.join(', ')}. Set them in .env or your process environment before booting.`)
  }

  return envProxy as RequiredEnv<Keys[number]>
}
