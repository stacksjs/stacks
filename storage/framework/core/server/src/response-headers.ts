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

function extractPathname(url: string): string {
  const schemeEnd = url.indexOf('://')

  if (schemeEnd !== -1) {
    const pathStart = url.indexOf('/', schemeEnd + 3)
    if (pathStart === -1) return '/'

    const queryIdx = url.indexOf('?', pathStart)
    const hashIdx = url.indexOf('#', pathStart)
    const end = queryIdx !== -1 && hashIdx !== -1
      ? Math.min(queryIdx, hashIdx)
      : (queryIdx !== -1 ? queryIdx : (hashIdx !== -1 ? hashIdx : url.length))
    return url.slice(pathStart, end)
  }

  return new URL(url).pathname
}

/** Configured public asset headers, applied by both development and production hosts. */
export function applyResponseHeaders(request: Request, response: Response, rules?: Record<string, Record<string, string>>): Response | undefined {
  if (!rules || response.status === 101) return

  const pathname = extractPathname(request.url)
  if (hasTraversalSegment(pathname)) return

  let matched: Array<[string, string]> | undefined

  for (const pattern in rules) {
    if (!Object.prototype.hasOwnProperty.call(rules, pattern)) continue

    const isMatch = pattern.endsWith('/*')
      ? pathname.startsWith(pattern.slice(0, -1))
      : pathname === pattern
    if (!isMatch) continue

    const ruleHeaders = rules[pattern]
    if (!ruleHeaders) continue

    matched ??= []

    for (const key in ruleHeaders) {
      if (Object.prototype.hasOwnProperty.call(ruleHeaders, key))
        matched.push([key, ruleHeaders[key]!])
    }
  }

  if (!matched || matched.length === 0) return

  try {
    for (const [key, value] of matched) response.headers.set(key, value)
  }
  catch {
    const headers = new Headers(response.headers)
    for (const [key, value] of matched) headers.set(key, value)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }
}
