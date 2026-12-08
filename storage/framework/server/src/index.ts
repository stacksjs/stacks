import process from 'node:process'
import { config, overridesReady } from '@stacksjs/config'
import { assertDatabaseTlsAtBoot } from '@stacksjs/database'
import { log } from '@stacksjs/logging/runtime'
import { serverResponse } from '@stacksjs/router/runtime'
import {
  injectGlobalAutoImports,
  installProcessLifecycle,
  resolveServerTimeouts,
  serverRequestBodyOptions,
} from '@stacksjs/server'
import { retry } from '@stacksjs/utils/retry'

// Ensure config overrides and global auto-imports are ready before serving or
// executing queue jobs.
await overridesReady
await injectGlobalAutoImports()

// A database setting the compliance profile does not allow stops the server
// and the queue job here, with the reason, before anything connects
// (stacksjs/stacks#3616).
await assertDatabaseTlsAtBoot()

if (process.env.QUEUE_WORKER) {
  if (!process.env.JOB)
    throw new Error('Missing JOB environment variable')

  // Sanitize job name to prevent path traversal
  const jobName = process.env.JOB.replace(/\.ts$/, '').replace(/[^a-zA-Z0-9_-]/g, '')
  const jobModule = await import(`./app/Jobs/${jobName}`)

  await log.info('Running job...', jobName)

  if (typeof jobModule.default.handle === 'function') {
    await retry(() => jobModule.default.handle(), {
      backoffFactor: Number(process.env.JOB_BACKOFF_FACTOR) || 2,
      retries: Number(process.env.JOB_RETRIES) || 3,
      initialDelay: Number(process.env.JOB_INITIAL_DELAY) || 1000,
      jitter: process.env.JOB_JITTER === 'true',
    })
  }
  else {
    throw new TypeError('`handle()` function is undefined')
  }

  process.exit(0)
}

const development = process.env.APP_ENV?.toLowerCase() !== 'production' && process.env.APP_ENV?.toLowerCase() !== 'prod'

const port = Number(process.env.PORT) || 3000
const timeouts = resolveServerTimeouts(config.server)

const server = Bun.serve({
  ...serverRequestBodyOptions(config.server?.maxRequestBodySize),
  idleTimeout: timeouts.idleTimeout,
  port,
  development,

  // SO_REUSEPORT (Linux) lets a new release's instance bind the same
  // port while the old one still serves — the kernel balances between
  // them — which is what makes zero-downtime deploys possible (ts-cloud
  // starts the new unit, health-gates it, then stops the old one).
  // Deliberately off in dev: there, two servers fighting over one port
  // should fail loudly with EADDRINUSE, not silently split traffic.
  reusePort: !development,

  // No `websocket` here, so Bun cannot upgrade a request: one asking for a
  // websocket is answered like any other, through the router, which 404s an
  // unmatched path. This used to upgrade every such request, on any path and
  // unauthenticated, to handlers that did nothing - an open socket per
  // request, held until the idle timeout, and an entry point a later handler
  // would have inherited without auth (stacksjs/stacks#2864). Realtime runs
  // its own server and authorizes its connections.
  async fetch(request: Request): Promise<Response> {
    return serverResponse(request)
  },
})

// Unified graceful drain & process-level error handling for zero-downtime deploys.
installProcessLifecycle({
  server,
  name: 'stacks-server',
  shutdownTimeoutMs: Number(process.env.SHUTDOWN_GRACE_MS) || 15_000,
})

console.log(`Listening on http://localhost:${server.port} ...`)
