import { sha256Hex } from './hash-chain'

/**
 * Weak/strong SHA-256 ETag and HTTP `If-None-Match` -> `304 Not Modified`
 * helpers for JSON, SVG, and static-like API responses.
 */

export function computeWeakEtag(payload: string | Uint8Array): string {
  return `W/"${sha256Hex(payload).slice(0, 24)}"`
}

export function matchesIfNoneMatch(ifNoneMatchHeader: string | null | undefined, etag: string): boolean {
  if (!ifNoneMatchHeader)
    return false

  const target = etag.replace(/^W\//, '').trim()
  return ifNoneMatchHeader
    .split(',')
    .map(part => part.trim())
    .some(part => part === '*' || part.replace(/^W\//, '') === target)
}

export function respondJsonWithEtag(
  request: { headers?: Headers | null },
  data: unknown,
  options: { headers?: Record<string, string>, cacheControl?: string } = {},
): Response {
  const body = JSON.stringify(data)
  const etag = computeWeakEtag(body)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'ETag': etag,
    'Cache-Control': options.cacheControl ?? 'public, max-age=60, stale-while-revalidate=300',
    ...(options.headers ?? {}),
  }

  const inm = request.headers?.get?.('if-none-match')
  if (matchesIfNoneMatch(inm, etag))
    return new Response(null, { status: 304, headers })

  return new Response(body, { status: 200, headers })
}
