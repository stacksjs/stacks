import type { Collector } from '../collectors'
import { cookieNames, redact, redactHeaders, redactQuery, redactUrl } from '../redact'

function parsedInput(request: Request): unknown {
  // The router leaves a parsed body on the request. Read it if it is there:
  // reading the stream here would take it from the handler.
  const carried = request as Request & { jsonBody?: unknown, formBody?: unknown }
  const body = carried.jsonBody ?? carried.formBody
  return body && typeof body === 'object' ? redact(body, { maxDepth: 5 }) : undefined
}

export const requestCollector: Collector = {
  name: 'request',
  label: 'Request',
  collect(collection, response) {
    const { request, url } = collection
    const length = response.headers.get('content-length')
    return {
      method: request.method,
      url: redactUrl(url),
      path: url.pathname,
      host: url.host,
      query: redactQuery(url.searchParams),
      headers: redactHeaders(request.headers),
      cookies: cookieNames(request.headers.get('cookie')),
      contentType: request.headers.get('content-type') ?? undefined,
      input: parsedInput(request),
      response: {
        status: response.status,
        headers: redactHeaders(response.headers),
        contentType: response.headers.get('content-type') ?? undefined,
        size: length && /^\d+$/.test(length) ? Number(length) : undefined,
      },
    }
  },
}
