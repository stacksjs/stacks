/**
 * Runtime Secret & PII Scrubber for outbound webhooks, audit logs, and telemetry.
 *
 * Detects and redacts prefixed API keys (`of_live_`, `stx_live_`, `sk_live_`,
 * `whsec_`), Bearer tokens, PEM private keys, and sensitive credential fields
 * before payloads leave the application boundary.
 */

const SECRET_KEY_RE = /(password|passwd|secret|token|private_key|api_key|totp|recovery_code|authorization|cookie)/i
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\b(?:of|stx|sk)_(?:live|test|boot|canary)_[a-zA-Z0-9_-]{12,}\b/g,
  /\bwhsec_[a-fA-F0-9]{16,}\b/g,
  /\bBearer\s+[a-zA-Z0-9._~+/-]{16,}=*/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
]

export function containsRawSecret(text: string): boolean {
  for (const re of SECRET_VALUE_PATTERNS) {
    re.lastIndex = 0
    if (re.test(text))
      return true
  }
  return false
}

export function scrubSecretsFromString(text: string): string {
  let out = text
  for (const re of SECRET_VALUE_PATTERNS) {
    re.lastIndex = 0
    out = out.replace(re, '[REDACTED_SECRET]')
  }
  return out
}

export function scrubSecretsFromObject<T>(value: T, depth = 0): T {
  if (value === null || value === undefined)
    return value
  if (depth > 12)
    return '[REDACTED_DEPTH_LIMIT]' as unknown as T
  if (typeof value === 'string')
    return scrubSecretsFromString(value) as unknown as T
  if (Array.isArray(value))
    return value.map(item => scrubSecretsFromObject(item, depth + 1)) as unknown as T
  if (typeof value !== 'object')
    return value

  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_RE.test(key))
      out[key] = '[REDACTED]'
    else
      out[key] = scrubSecretsFromObject(val, depth + 1)
  }
  return out as T
}
