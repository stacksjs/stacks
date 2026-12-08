import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDashboardNativeWindow } from '../../storage/framework/core/actions/src/dev/dashboard-native'
import { dashboardBackendWatchRoots } from '../../storage/framework/core/actions/src/dev/dashboard-supervisor'
import { findAvailablePort, isPortAvailable } from '../../storage/framework/core/actions/src/dev/dashboard-utils'

const ROOT = join(import.meta.dir, '../..')

function readFile(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8')
}

describe('Phase 3a: dev server supervisor, ports, watchers, Craft shutdown, and startup order', () => {
  it('consolidates framework/core watch roots to a single directory instead of 90+ per-package handles', () => {
    const roots = dashboardBackendWatchRoots()
    expect(roots.length).toBeLessThanOrEqual(10)
    expect(roots.some(root => root.endsWith('/storage/framework/core'))).toBe(true)
  })

  it('resolves ephemeral port 0 to a real positive port and detects occupied ports', async () => {
    const ephemeral = await findAvailablePort(0)
    expect(ephemeral).toBeGreaterThan(0)
    expect(ephemeral).toBeLessThanOrEqual(65535)

    const occupied = Bun.serve({ hostname: '127.0.0.1', port: 0, reusePort: false, fetch: () => new Response('ok') })
    try {
      const boundPort = occupied.port
      expect(typeof boundPort).toBe('number')
      expect(await isPortAvailable(boundPort!, '127.0.0.1')).toBe(false)
    }
    finally {
      await occupied.stop(true)
    }
  })

  it('aborts openDashboardNativeWindow immediately when shutdown signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const proc = await openDashboardNativeWindow('http://127.0.0.1:3002', false, controller.signal)
    expect(proc).toBeUndefined()
  })

  it('verifies PORT_DASHBOARD propagation, watcher error handlers, explicit restart queueing, and bootstrap ordering', () => {
    const devCmd = readFile('storage/framework/core/buddy/src/commands/dev.ts')
    expect(devCmd).toContain('process.env.PORT_DASHBOARD ?? process.env.PORT_ADMIN')
    expect(devCmd).toContain('process.env.PORT_DASHBOARD = String(dashboardPort)')
    expect(devCmd).toContain('companionPromises')

    const daemonSup = readFile('storage/framework/core/actions/src/daemon/supervisor.ts')
    expect(daemonSup).toContain('PORT_DASHBOARD: String(port)')

    const dashSup = readFile('storage/framework/core/actions/src/dev/dashboard-supervisor.ts')
    expect(dashSup).toContain("watcher.on('error'")
    expect(dashSup).toContain("String(filename) === '.env'")
    expect(dashSup).toContain('enqueueExplicitRestart')
    expect(dashSup).toContain('stopDashboardReverseProxy')
    expect(dashSup).toContain('nativeWindowPromise')

    const dashboardEntry = readFile('storage/framework/core/actions/src/dev/dashboard.ts')
    expect(dashboardEntry).toContain('await prepareDashboardBootstrap()')
    expect(dashboardEntry.indexOf('await prepareDashboardBootstrap()')).toBeLessThan(dashboardEntry.indexOf('discoverProjectModels()'))

    const viewsEntry = readFile('storage/framework/core/actions/src/dev/views.ts')
    expect(viewsEntry).toContain('if (!projectServeLoaded)')

    const appSession = readFile('storage/framework/core/actions/src/dev/app-session.ts')
    expect(appSession).toContain('let worker: AppWorker | undefined')
    expect(appSession).toContain('worker?.target?.onMessage(message)')
  })
})
