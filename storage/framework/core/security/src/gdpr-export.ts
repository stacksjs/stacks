import { canonicalSecurityJson, sha256Hex } from './hash-chain'

/**
 * Declarative GDPR Art. 15 (Right of Access) & Art. 20 (Data Portability)
 * subject export builder with recursive credential/secret field redaction and
 * tamper-evident SHA-256 digest.
 */

const DEFAULT_REDACTED_PATTERN = /(password|passwd|secret|token|recovery_code|private_key|totp|otp|two_factor|api_key|salt|hash)/i

const INLINE_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(https?:\/\/)([^:@\s/]+):([^@\s/]+)@/gi,
]

function scrubInlineSecrets(input: string): string {
  let out = input
  out = out.replace(INLINE_SECRET_PATTERNS[0]!, '[REDACTED_PRIVATE_KEY]')
  out = out.replace(INLINE_SECRET_PATTERNS[1]!, 'Bearer [REDACTED]')
  out = out.replace(INLINE_SECRET_PATTERNS[2]!, '$1[REDACTED]:[REDACTED]@')
  return out
}

export function redactSensitiveFields(
  value: unknown,
  options: { extraSensitiveKeys?: readonly string[], maxDepth?: number } = {},
  depth: number = 0,
  seen?: WeakSet<object>,
): unknown {
  const maxDepth = options.maxDepth ?? 12
  if (value === null || value === undefined)
    return value
  if (typeof value === 'string')
    return scrubInlineSecrets(value)
  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (typeof value !== 'object')
    return value
  if (depth > maxDepth)
    return '[REDACTED_MAX_DEPTH]'

  const visited = seen ?? new WeakSet<object>()
  if (visited.has(value))
    return '[REDACTED_CIRCULAR]'

  visited.add(value)

  if (Array.isArray(value))
    return value.map(item => redactSensitiveFields(item, options, depth + 1, visited))

  const extra = new Set((options.extraSensitiveKeys ?? []).map(k => k.toLowerCase()))
  const out: Record<string, unknown> = {}

  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (DEFAULT_REDACTED_PATTERN.test(key) || extra.has(key.toLowerCase()))
      continue

    out[key] = redactSensitiveFields(val, options, depth + 1, visited)
  }

  return out
}

export interface GdprDataExportPackage {
  version: 1
  regulation: 'GDPR Art. 15 / Art. 20'
  subjectId: string
  exportedAt: string
  categories: Record<string, unknown>
  exportSha256: string
}

export function buildGdprDataExport(
  subjectId: string | number,
  categories: Record<string, unknown>,
  options: { extraSensitiveKeys?: readonly string[], now?: Date } = {},
): GdprDataExportPackage {
  const sanitized = redactSensitiveFields(categories, options) as Record<string, unknown>
  const body = {
    version: 1 as const,
    regulation: 'GDPR Art. 15 / Art. 20' as const,
    subjectId: String(subjectId),
    exportedAt: (options.now ?? new Date()).toISOString(),
    categories: sanitized,
  }
  return {
    ...body,
    exportSha256: sha256Hex(canonicalSecurityJson(body)),
  }
}
