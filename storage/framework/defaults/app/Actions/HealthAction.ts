// Health check: real probes for every component the app has configured.
//
// Every row is a measurement. When custom checks are registered on
// `@stacksjs/health`'s `Health` registry, `/health` serves their report via
// `createHealthResponse()` (supporting JSON/HTML content negotiation). When no
// custom `Health` checks are registered (or explicit component overrides are
// passed), it falls back to probing the database, cache, queue and registered
// router probes through `checkApplicationComponents()`.
//
// `/up` provides a zero-dependency liveness probe via `createUpResponse()`.

import type { UpResponseOptions } from '@stacksjs/health'
import { config } from '@stacksjs/config'
import { createHealthResponse, createUpResponse, Health } from '@stacksjs/health'
import { checkApplicationComponents, healthReportStatusCode, route } from '@stacksjs/router'

export function upResponse(options: UpResponseOptions = {}): Response {
  const app = options.app ?? config.app?.name
  return createUpResponse({
    ...(app ? { app } : {}),
    ...(options.version ? { version: options.version } : {}),
  })
}

export async function healthResponse(
  options: Parameters<typeof checkApplicationComponents>[0] = {},
  request?: Request,
): Promise<Response> {
  const hasExplicitComponents = Array.isArray((options as { components?: unknown[] }).components)

  if (!hasExplicitComponents && Health.list().length > 0) {
    const report = await Health.run()
    return createHealthResponse(report, { format: 'auto', request })
  }

  const report = await checkApplicationComponents(options)
  return Response.json(report, {
    status: healthReportStatusCode(report),
    headers: { 'Cache-Control': 'no-store' },
  })
}

export default {
  name: 'Health',
  description: 'Probes the configured database, cache, queue and registered health checks; 503 when a required one fails',
  path: '/health',

  async handle(request?: Request) {
    return await healthResponse({}, request)
  },
}

// Register both `/health` and `/up` routes
route.get('/health', async (request?: Request) => await healthResponse({}, request))
route.get('/up', () => upResponse())
