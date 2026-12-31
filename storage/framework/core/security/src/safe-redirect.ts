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
  options: { allowedHosts?: string[], allowedOrigins?: string[], requireHttps?: boolean, fallbackPath?: string } = {},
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

    if (options.requireHttps && parsed.protocol !== 'https:') {
      return { safe: false, sanitizedUrl: fallback, reason: 'https_required' }
    }

    if (parsed.username || parsed.password) {
      return { safe: false, sanitizedUrl: fallback, reason: 'credentials_in_url_rejected' }
    }

    const allowedOrigins = (options.allowedOrigins ?? []).map(o => o.trim().toLowerCase()).filter(Boolean)
    if (allowedOrigins.length > 0 && allowedOrigins.includes(parsed.origin.toLowerCase())) {
      return { safe: true, sanitizedUrl: parsed.toString() }
    }

    const allowedHosts = (options.allowedHosts ?? []).map(h => h.trim().toLowerCase()).filter(Boolean)
    const hostMatched = allowedHosts.some((entry) => {
      if (entry.includes('://')) {
        try {
          return new URL(entry).origin.toLowerCase() === parsed.origin.toLowerCase()
        }
        catch {
          return false
        }
      }
      // Match host (hostname + explicit non-default port) to prevent cross-port redirects.
      return entry === parsed.host.toLowerCase()
    })

    if (!hostMatched) {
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
  // RFC 5987 attr-char encoding also percent-encodes `!`, `'`, `(`, `)`, and `*`.
  const encodedUtf8 = encodeURIComponent(base).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`
}
