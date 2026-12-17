import { canonicalSecurityJson, sha256Hex } from './hash-chain'

/**
 * Declarative GDPR Art. 15 (Right of Access) & Art. 20 (Data Portability)
 * subject export builder with recursive credential/secret field redaction and
 * tamper-evident SHA-256 digest.
 */

const DEFAULT_REDACTED_PATTERN = /(password|passwd|secret|token|recovery_code|private_key|totp|otp|two_factor|api_key|salt|hash)/i

export function redactSensitiveFields(
  value: unknown,
  options: { extraSensitiveKeys?: readonly string[], maxDepth?: number } = {},
  depth = 0,
): unknown {
  const maxDepth = options.maxDepth ?? 12
  if (depth > maxDepth || value === null || value === undefined)
    return value
  if (Array.isArray(value))
    return value.map(item => redactSensitiveFields(item, options, depth + 1))
  if (typeof value !== 'object')
    return value

  const extra = new Set((options.extraSensitiveKeys ?? []).map(k => k.toLowerCase()))
  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (DEFAULT_REDACTED_PATTERN.test(key) || extra.has(key.toLowerCase()))
      continue
    out[key] = redactSensitiveFields(val, options, depth + 1)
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
