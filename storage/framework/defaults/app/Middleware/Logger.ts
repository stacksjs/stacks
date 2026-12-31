import { randomUUID } from 'node:crypto'
import { log } from '@stacksjs/logging'
import { Middleware } from '@stacksjs/router'

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/

function resolveRequestId(request: { headers?: Headers, _requestId?: string }): string {
  const existing = request._requestId
  if (typeof existing === 'string' && SAFE_REQUEST_ID_RE.test(existing))
    return existing

  const inbound = request.headers?.get?.('x-request-id')?.trim()
  if (inbound && SAFE_REQUEST_ID_RE.test(inbound))
    return inbound

  return randomUUID()
}

export default new Middleware({
  name: 'Logger',
  priority: 2,
  async handle(request) {
    const start = performance.now()
    const method = request?.method || 'UNKNOWN'
    const url = request?.url || 'unknown'
    let path = 'unknown'

    try {
      path = url ? new URL(url, 'http://localhost').pathname : 'unknown'
    }
    catch {
      path = url
    }

    const requestId = resolveRequestId(request)
    request._requestId = requestId
    request._responseHeaders = {
      ...request._responseHeaders,
      'X-Request-Id': requestId,
    }

    const after = (request._afterResponse ??= [])
    after.push(({ status, durationMs }) => {
      const elapsed = Number.isFinite(durationMs)
        ? Math.round(durationMs * 100) / 100
        : Math.round((performance.now() - start) * 100) / 100
      const entry = {
        method,
        path,
        status,
        durationMs: elapsed,
        requestId,
      }
      if (status >= 500)
        log.error(`${method} ${path} ${status} (${elapsed}ms) [${requestId}]`, entry)
      else if (status >= 400)
        log.warn(`${method} ${path} ${status} (${elapsed}ms) [${requestId}]`, entry)
      else
        log.info(`${method} ${path} ${status} (${elapsed}ms) [${requestId}]`, entry)
    })

    return undefined
  },
})
