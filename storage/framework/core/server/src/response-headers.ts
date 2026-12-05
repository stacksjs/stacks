function hasTraversalSegment(pathname: string): boolean {
  if (pathname.includes('\0') || pathname.includes('\\')) return true
  try {
    const decoded = decodeURIComponent(pathname)
    return decoded.includes('\0') || decoded.includes('\\') || decoded.split('/').some(seg => seg === '..')
  }
  catch {
    return true
  }
}

/** Configured public asset headers, applied by both development and production hosts. */
export function applyResponseHeaders(request: Request, response: Response, rules?: Record<string, Record<string, string>>): Response | undefined {
  if (!rules || response.status === 101) return
  const pathname = new URL(request.url).pathname
  if (hasTraversalSegment(pathname)) return
  const values = Object.entries(rules).filter(([pattern]) => pattern.endsWith('/*') ? pathname.startsWith(pattern.slice(0, -1)) : pathname === pattern).flatMap(([, headers]) => Object.entries(headers))
  if (!values.length) return
  try {
    for (const [key, value] of values) response.headers.set(key, value)
  }
  catch {
    const headers = new Headers(response.headers)
    for (const [key, value] of values) headers.set(key, value)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }
}
