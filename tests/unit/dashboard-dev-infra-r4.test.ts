import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../..')
const read = (rel: string): string => readFileSync(resolve(ROOT, rel), 'utf8')

describe('Round 4 Phase 3a: Relay, supervisor, symlink canonicalization, non-relay shutdown & process safety', () => {
  it('bounds serve-relay waiting queue and disables allowHalfOpen pinning (#83)', () => {
    const relay = read('storage/framework/core/cli/src/serve-relay.ts')
    expect(relay).toContain('MAX_WAITING_SOCKETS = 256')
    expect(relay).toContain('WAITING_SOCKET_TIMEOUT_MS = 15_000')
    expect(relay).toContain('allowHalfOpen: false')
    expect(relay).not.toContain('allowHalfOpen: true')
  })

  it('hardens daemon supervisor timeout SIGKILL, occupied port refusal, symlink canonicalization, and 127.0.0.1 probe (#84, #86)', () => {
    const sup = read('storage/framework/core/actions/src/daemon/supervisor.ts')
    const net = read('storage/framework/core/actions/src/daemon/net.ts')
    const proj = read('storage/framework/core/actions/src/dev/dashboard-projects.ts')

    expect(sup).toContain('canonicalRoot(')
    expect(sup).toContain('if (!foundFreePort || port > 65535)')
    expect(sup).toContain("dashboard.process.kill('SIGKILL')")
    expect(net).toContain("hostname: '127.0.0.1'")
    expect(proj).toContain('canonicalPath(project.path) === canonicalPath(options.root)')
  })

  it('guards page-availability remote.ts require and invalidates require cache in page-availability & sidebar (#85)', () => {
    const avail = read('storage/framework/defaults/resources/functions/dashboard/page-availability.ts')
    const sidebar = read('storage/framework/defaults/resources/functions/dashboard/sidebar.ts')

    expect(avail).toContain('delete require.cache[resolved]')
    expect(avail).toContain('catch {')
    expect(sidebar).toContain('delete requireFrom.cache[resolved]')
  })

  it('hardens dashboard-config Host/Origin/size checks, views proxy errors, proxy HEAD Content-Length, and non-relay shutdown (#92-#96)', () => {
    const cfg = read('storage/framework/core/actions/src/dev/dashboard-config.ts')
    const views = read('storage/framework/core/actions/src/dev/views.ts')
    const proxy = read('storage/framework/core/server/src/proxy.ts')
    const devDash = read('storage/framework/core/actions/src/dev/dashboard.ts')
    const updateJob = read('storage/framework/core/actions/src/dev/dashboard-software-update-job.ts')
    const updates = read('storage/framework/core/actions/src/dev/dashboard-software-updates.ts')

    expect(cfg).toContain('allowedHosts.has(host)')
    expect(cfg).toContain('originAllowed')
    expect(cfg).toContain('MAX_CONFIG_SOURCE_BYTES * 2')
    expect(views).toContain('safeProxy(')
    expect(proxy).toContain("if (req.method !== 'HEAD')")
    expect(devDash).toContain("process.on('SIGHUP', shutdownNonRelay)")
    expect(devDash).toContain('stopDashboardReverseProxy(dashboardDomain, verbose)')
    expect(devDash).toContain('void terminateNativeApp(app)')
    expect(updateJob).toContain('if (buddyPid && !exited)')
    expect(updates).toContain('checkedBySource')
  })

  it('hardens atomic project writes, port reservation locking, Craft late-resolve cleanup, proxy timers, and GitHub issues null safety (#101, #102, #108)', () => {
    const projects = read('storage/framework/core/path/src/projects.ts')
    const sup = read('storage/framework/core/actions/src/dev/dashboard-supervisor.ts')
    const dashProxy = read('storage/framework/core/actions/src/dev/dashboard-proxy.ts')
    const issues = read('storage/framework/core/actions/src/dev/dashboard-github-issues.ts')

    expect(projects).toContain('withPortReservationLock(')
    expect(projects).toContain('rmSync(temporary, { force: true })')
    expect(sup).toContain('if (!spawnedNative && nativeWindowPromise)')
    expect(dashProxy).toContain('let settled = false')
    expect(dashProxy).toContain('clearTimeout(timer)')
    expect(issues).toContain("typeof issue.updated_at === 'string'")
    expect(issues).toContain('Array.isArray(issue.labels)')
  })
})
