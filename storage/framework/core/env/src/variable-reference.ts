const ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

// Matches the `${VAR}`, `${VAR:-default}`, `${VAR-default}`, `${VAR:+alt}`,
// `${VAR+alt}` expressions (with up to one nested `${...}`) that `parser.ts`
// expands on load.
const VARIABLE_REFERENCE_PATTERN = /\$\{[A-Za-z_][A-Za-z0-9_]*(?:(?::-|-|:\+|\+)(?:[^{}]|\$\{[^{}]*\})*)?\}/

/**
 * Whether `value` is purely a `${VAR}` variable reference (including a
 * variable-only default or alternate such as `${A:-${B}}`) with no literal
 * payload or command substitution.
 *
 * Pure references hold no secret of their own — only the name of another
 * variable. Leaving them unencrypted lets `parse()` expand them against the
 * decrypted values of the referenced variables while keeping decrypted secrets
 * strictly non-expanding.
 */
export function isPureVariableReference(value: string, depth: number = 0): boolean {
  if (!value.startsWith('${') || !value.endsWith('}'))
    return false

  const inner = value.slice(2, -1)
  if (ENV_VAR_NAME.test(inner))
    return true

  if (depth >= 1)
    return false

  const match = inner.match(/^([A-Za-z_][A-Za-z0-9_]*)(:-|-|:\+|\+)(.*)$/)
  if (!match)
    return false

  const fallback = match[3] ?? ''
  return fallback === '' || isPureVariableReference(fallback, depth + 1)
}

/**
 * Whether `value` contains an expandable `${...}` reference.
 */
export function containsVariableReference(value: string): boolean {
  return value.includes('${') && VARIABLE_REFERENCE_PATTERN.test(value)
}
