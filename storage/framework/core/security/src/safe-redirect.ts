export interface SafeRedirectResult {
  safe: boolean
  sanitizedUrl: string
  reason?: string
}

/**
 * Validates a user-supplied redirect target against open-redirect phishing
 * (`//evil.com`, `/\evil.com`, `javascript:`, `data:`, control chars, or
 * unapproved external hosts).
 */
export function validateSafeRedirectUrl(
  rawUrl: string | null | undefined,
  options: { allowedHosts?: string[], fallbackPath?: string } = {},
): SafeRedirectResult {
  const fallback = options.fallbackPath ?? '/'
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { safe: true, sanitizedUrl: fallback }
  }
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return { safe: true, sanitizedUrl: fallback }
  }
  if (/[\x00-\x1f\x7f\\]/.test(trimmed)) {
    return { safe: false, sanitizedUrl: fallback, reason: 'control_or_backslash_rejected' }
  }
  // Reject protocol-relative redirects (`//attacker.com`)
  if (trimmed.startsWith('//')) {
    return { safe: false, sanitizedUrl: fallback, reason: 'protocol_relative_rejected' }
  }
  // Safe root-relative path
  if (trimmed.startsWith('/')) {
    return { safe: true, sanitizedUrl: trimmed }
  }

  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { safe: false, sanitizedUrl: fallback, reason: 'disallowed_scheme' }
    }
    if (parsed.username || parsed.password) {
      return { safe: false, sanitizedUrl: fallback, reason: 'credentials_in_url_rejected' }
    }
    const allowed = (options.allowedHosts ?? []).map(h => h.toLowerCase())
    if (!allowed.includes(parsed.hostname.toLowerCase())) {
      return { safe: false, sanitizedUrl: fallback, reason: 'untrusted_redirect_host' }
    }
    return { safe: true, sanitizedUrl: parsed.toString() }
  }
  catch {
    return { safe: false, sanitizedUrl: fallback, reason: 'malformed_redirect_url' }
  }
}

/**
 * Builds an injection-safe RFC 6266 `Content-Disposition` attachment header,
 * stripping CRLF, path separators, quotes, and control bytes.
 */
export function buildSafeContentDisposition(rawFilename: string, disposition: 'attachment' | 'inline' = 'attachment'): string {
  const base = rawFilename
    .replace(/[\r\n\x00-\x1f\x7f]/g, '')
    .replace(/[/\\]/g, '_')
    .replace(/["';]/g, '')
    .trim()
    .slice(0, 128) || 'download.bin'
  const asciiFallback = base.replace(/[^\x20-\x7e]/g, '_')
  const encodedUtf8 = encodeURIComponent(base)
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`
}
