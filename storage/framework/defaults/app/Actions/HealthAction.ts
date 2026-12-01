// Health check: real probes for every component the app has configured.
//
// Every row is a measurement. The database, the cache and (when a queue driver
// other than `sync` is set) the queue are probed through the same native health
// service `/api/health` uses; nothing is reported that was not checked, and no
// latency or uptime figure is made up. When a component fails the response is a
// 503, `critical` if a required component failed and `degraded` otherwise, so
// an uptime monitor or a deploy check reading it is told the truth.

import { checkApplicationComponents, healthReportStatusCode, route } from '@stacksjs/router'

export async function healthResponse(options: Parameters<typeof checkApplicationComponents>[0] = {}): Promise<Response> {
  const report = await checkApplicationComponents(options)
  return Response.json(report, {
    status: healthReportStatusCode(report),
    headers: { 'Cache-Control': 'no-store' },
  })
}

export default {
  name: 'Health',
  description: 'Probes the configured database, cache and queue; 503 when one fails',
  path: '/health',

  async handle() {
    return await healthResponse()
  },
}

// Also register as a route for redundancy
route.get('/health', async () => await healthResponse())
