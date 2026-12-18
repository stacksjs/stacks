/**
 * Security response-header helpers for capability URLs and private API routes.
 *
 * Capability URLs carry bearer-style authorization inside the URL path or
 * query string; leaking them via `Referer` headers, search indexing, or
 * shared proxies breaks the security boundary.
 */

export function capabilityUrlHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'Cache-Control': 'private, no-store, max-age=0',
    'Pragma': 'no-cache',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    ...extra,
  }
}

export function privateApiHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'Cache-Control': 'private, no-store',
    'Vary': 'Cookie, Authorization',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    ...extra,
  }
}
