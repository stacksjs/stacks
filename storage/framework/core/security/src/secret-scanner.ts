/**
 * Runtime Secret & PII Scrubber for outbound webhooks, audit logs, and telemetry.
 *
 * Detects and redacts prefixed API keys (`of_live_`, `stx_live_`, `sk_live_`,
 * `whsec_`), Bearer tokens, PEM private keys, and sensitive credential fields
 * before payloads leave the application boundary.
 */

const SECRET_KEY_RE = /(password|passwd|secret|token|private_key|api_key|totp|recovery_code|authorization|cookie)/i
const SECRET_RULES: ReadonlyArray<{ label: string, pattern: RegExp }> = [
  { label: 'API Key', pattern: /\b(?:of|stx|sk)_(?:live|test|boot|canary)_[a-zA-Z0-9_-]{12,}\b/g },
  { label: 'OpenAI/Anthropic Key', pattern: /\bsk-(?:proj-|ant-[a-z0-9-]+-)?[a-zA-Z0-9_-]{20,}\b/g },
  { label: 'GitHub Token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{24,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b/g },
  { label: 'AWS Access Key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { label: 'Slack Token', pattern: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/g },
  { label: 'Google API Key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { label: 'Webhook Secret', pattern: /\bwhsec_[a-fA-F0-9]{16,}\b/g },
  { label: 'Bearer Token', pattern: /\bBearer\s+[a-zA-Z0-9._~+/-]{16,}=*/gi },
  { label: 'Private Key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
]

export function findRawSecrets(text: string): string[] {
  const found: string[] = []

  for (const rule of SECRET_RULES) {
    rule.pattern.lastIndex = 0
    if (rule.pattern.test(text))
      found.push(rule.label)
  }

  return found
}

export function containsRawSecret(text: string): boolean {
  return findRawSecrets(text).length > 0
}

export function scrubSecretsFromString(text: string): string {
  let out = text

  for (const rule of SECRET_RULES) {
    rule.pattern.lastIndex = 0
    out = out.replace(rule.pattern, '[REDACTED_SECRET]')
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
