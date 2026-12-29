import type { OwnedProcess } from '@stacksjs/cli/owned-process'
import type { FSWatcher } from 'node:fs'
import { existsSync, watch } from 'node:fs'
import process from 'node:process'
import { spawnOwnedProcess } from '@stacksjs/cli/owned-process'
import { createServeRelay, reserveRelayWorkerPort, retireRelayWorker } from '@stacksjs/cli/serve-relay'
import { clearProjectService, defaultsPath, projectPath, recordProjectService, storagePath } from '@stacksjs/path'
import { serveAppRestart } from './app-session-control'
import { openDashboardNativeWindow } from './dashboard-native'
import { createIdleExit } from './dashboard-projects'
import { dashboardHttpsAnswers, startDashboardReverseProxy, stopDashboardReverseProxy } from './dashboard-proxy'
import { runningDashboardInstance } from './dashboard-restart'
import { findAvailablePort } from './dashboard-utils'
import { frontendBuildId } from './frontend-hmr'

const BACKEND_SOURCE_RE = /\.(?:[cm]?[jt]sx?|json)$/i
const DECLARATION_RE = /\.d\.[cm]?ts$/i
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i
// A core package's own source, as the core root's watcher names it:
// `<package>/src/...`. The root is watched whole, one handle instead of one
// per package, so a package's `dist`, its tests and its `node_modules` are
// reported too, and a `src` directory deeper than the package's own is one
// of those, not the package's source.
const CORE_PACKAGE_SRC_RE = /^[^\\/]+[\\/]src[\\/]/

export function isDashboardBackendSource(filename: string): boolean {
  return BACKEND_SOURCE_RE.test(filename) && !DECLARATION_RE.test(filename) && !TEST_FILE_RE.test(filename)
}

/** Whether a path under the core root, relative to it, is in a package's own `src`. */
export function isDashboardCoreSource(filename: string): boolean {
  return CORE_PACKAGE_SRC_RE.test(filename)
}

export function dashboardBackendWatchRoots(): string[] {
  return [
    projectPath('app'),
    projectPath('routes'),
    projectPath('config'),
    projectPath('resources/functions'),
    defaultsPath('app'),
    defaultsPath('routes'),
    defaultsPath('resources/functions'),
    storagePath('framework/core'),
  ].filter(existsSync)
}

interface DashboardReadiness {
  instance: string
  domain: string | null
  url: string
}

type DashboardRelay = ReturnType<typeof createServeRelay>

interface DashboardWorker {
  child: OwnedProcess
  target: ReturnType<DashboardRelay['createTarget']>
  ready: Promise<DashboardReadiness>
}

const CRASH_BACKOFF_MS = [250, 1_000, 3_000] as const
const NATIVE_WINDOW_EXIT_GRACE_MS = 3_000

/**
 * An exit code in words. 137 is SIGKILL: nothing in the worker failed, it was
 * stopped from outside, and on a machine short of memory that is the system
 * (or a guard someone runs) making room.
 */
export function dashboardExitReason(code: number): string {
  return code === 137 ? 'code 137: stopped by the system, usually to free memory' : `code ${code}`
}

async function terminateProcessWithGrace(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
  try {
    proc.kill()
  }
  catch {
    return
  }

  let timer: ReturnType<typeof setTimeout> | undefined

  try {
    await Promise.race([
      proc.exited,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          try {
            proc.kill('SIGKILL')
          }
          catch { /* already exited */ }
          resolve()
        }, NATIVE_WINDOW_EXIT_GRACE_MS)
      }),
    ])
  }
  finally {
    if (timer)
      clearTimeout(timer)
  }
}

export async function runDashboardSupervisor(entry: string, args: string[]): Promise<number> {
  const root = projectPath()
  const configuredPort = process.env.PORT_DASHBOARD ?? process.env.PORT_ADMIN
  const preferredPort = configuredPort === '0' ? 0 : Number(configuredPort) || 3002
  const idleMs = Number(process.env.STACKS_DASHBOARD_IDLE_EXIT_MS) || 0
  const grace = Number(process.env.SHUTDOWN_GRACE_MS)
  const drainMs = Number.isFinite(grace) && grace > 0 ? grace : 15_000
  const verboseIndex = args.indexOf('--verbose')
  const verbose = process.env.STACKS_DEV_VERBOSE === '1' || (verboseIndex !== -1 && args[verboseIndex + 1] !== 'false')
  const shutdown = new AbortController()
  const hmrSession = crypto.randomUUID()
  const { promise: finished, resolve: finish } = Promise.withResolvers<number>()
  const workers = new Set<DashboardWorker>()
  const watchers: FSWatcher[] = []
  let active: DashboardWorker | undefined
  let browserUrl: string | undefined
  let readyDomain: string | null = null
  let instance: string | undefined
  let nativeWindow: ReturnType<typeof Bun.spawn> | undefined
  let nativeWindowPromise: Promise<ReturnType<typeof Bun.spawn> | undefined> | undefined
  let closeRestart: (() => void) | undefined
  let idle: ReturnType<typeof createIdleExit> | undefined
  let restarting: Promise<void> | undefined
  let restartTimer: ReturnType<typeof setTimeout> | undefined
  let reloadPending = false
  let crashTimestamps: number[] = []
  let hasBooted = false
  const relay = createServeRelay('127.0.0.1', preferredPort ? await findAvailablePort(preferredPort) : 0, () => idle?.touch())
  let publicPort: number

  function publish(readyInstance: string, url: string): void {
    recordProjectService(root, {
      name: 'dashboard',
      pid: process.pid,
      port: publicPort,
      url,
      startedAt: new Date().toISOString(),
      restartInstance: readyInstance,
      ...(idleMs > 0 ? { idleExitMs: idleMs } : {}),
    })
  }

  async function startWorker(): Promise<DashboardWorker> {
    const port = await reserveRelayWorkerPort()
    shutdown.signal.throwIfAborted()
    const workerInstance = crypto.randomUUID()
    const { promise: announced, resolve: announce } = Promise.withResolvers<DashboardReadiness>()
    let exited = false
    let target: DashboardWorker['target'] | undefined
    const child = spawnOwnedProcess([process.execPath, ...process.execArgv, entry, ...args], {
      cwd: root,
      env: {
        ...process.env,
        STACKS_DASHBOARD_WORKER: '1',
        STACKS_DASHBOARD_SUPERVISOR_PID: String(process.pid),
        STACKS_DASHBOARD_PUBLIC_PORT: String(publicPort),
        STACKS_DASHBOARD_PUBLIC_URL: browserUrl,
        STACKS_DASHBOARD_INSTANCE: workerInstance,
        STACKS_SERVE_RELAY_PORT: String(port),
        ...(hasBooted ? { STACKS_DASHBOARD_RESTARTING: '1' } : {}),
        STX_BUILD_ID: process.env.STX_BUILD_ID || frontendBuildId(entry, hmrSession, {
          serve: process.env.BUN_PLUGIN_STX_SRC,
          stx: process.env.STX_SRC,
        }),
      },
      stdin: 'ignore',
      stdout: 'inherit',
      stderr: 'inherit',
      stopGraceMs: 0,
      ipc(message) {
        target?.onMessage(message)

        if (message && typeof message === 'object' && 'type' in message && message.type === 'stacks:dashboard-ready'
          && 'instance' in message && message.instance === workerInstance
          && 'url' in message && typeof message.url === 'string'
          && 'domain' in message && (message.domain === null || typeof message.domain === 'string'))
          announce({ instance: workerInstance, domain: message.domain, url: message.url })
      },
    })
    const ready = announced.then(async (announcement) => {
      const deadline = Date.now() + 10_000

      while (!exited && !shutdown.signal.aborted && Date.now() < deadline) {
        if (await runningDashboardInstance(port) === workerInstance)
          return announcement

        await Bun.sleep(50)
      }

      throw new Error('The dashboard replacement did not answer its readiness check.')
    })
    void ready.catch(() => {})
    const worker = { child, target: target = relay.createTarget(port, child.send), ready }
    workers.add(worker)
    void child.exited.then(({ code }) => {
      exited = true
      worker.target.close()
      workers.delete(worker)

      if (active === worker && !shutdown.signal.aborted) {
        if (code === 0) {
          stop(0)
          return
        }

        const now = Date.now()
        crashTimestamps = crashTimestamps.filter(ts => now - ts < 30_000)
        crashTimestamps.push(now)

        if (crashTimestamps.length <= 3) {
          const delayMs = CRASH_BACKOFF_MS[crashTimestamps.length - 1] ?? 3_000
          console.error(`Dashboard worker exited unexpectedly (${dashboardExitReason(code)}). Restarting in ${delayMs}ms (${crashTimestamps.length}/3)...`)
          active = undefined
          scheduleRestart(delayMs)
        }
        else {
          console.error(`Dashboard worker exited ${crashTimestamps.length} times in 30s (${dashboardExitReason(code)}). Stopping supervisor.`)
          stop(code)
        }
      }
    }, (error: unknown) => {
      exited = true
      workers.delete(worker)
      worker.target.close()
      if (active === worker) {
        console.error('Dashboard worker failed:', error)
        stop(1)
      }
    })

    return worker
  }

  async function promote(worker: DashboardWorker): Promise<DashboardReadiness> {
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(90_000)])
    const wait = new AbortController()

    try {
      const ready = await Promise.race([
        worker.ready,
        worker.child.exited.then(({ code }) => { throw new Error(`The dashboard worker exited before it was ready (status ${code}).`) }),
        new Promise<never>((_, reject) => {
          const abort = () => reject(new Error('The dashboard worker did not become ready.'))
          if (signal.aborted)
            abort()
          else
            signal.addEventListener('abort', abort, { once: true, signal: wait.signal })
        }),
      ])
      shutdown.signal.throwIfAborted()
      const url = browserUrl ?? ready.url
      publish(ready.instance, url)
      relay.promote(worker.target)
      active = worker
      hasBooted = true
      instance = ready.instance
      browserUrl = url
      worker.child.send({ type: 'stacks:dashboard-url', url })
      return ready
    }
    finally {
      wait.abort()
    }
  }

  function restart(): Promise<void> {
    if (restarting)
      return restarting

    clearTimeout(restartTimer)
    reloadPending = false
    restarting = (async () => {
      shutdown.signal.throwIfAborted()
      const previous = active
      idle?.stop()
      const candidate = await startWorker()

      try {
        await promote(candidate)
      }
      catch (error) {
        await candidate.child.stop()
        throw error
      }

      // Retire the previous worker in the background. New source edits and
      // Restart Now can promote another worker while old requests finish.
      if (previous) {
        previous.child.send({ type: 'stacks:dashboard-hmr-reconnect' })
        void retireRelayWorker(previous.child, previous.target, drainMs).catch(error => console.error('Dashboard worker drain failed:', error))
      }
    })().finally(() => {
      restarting = undefined
      if (!shutdown.signal.aborted)
        idle = createIdleExit(idleMs, stop)
      if (reloadPending)
        scheduleRestart()
    })

    return restarting
  }

  function enqueueExplicitRestart(): Promise<void> {
    if (!restarting)
      return restart()

    return restarting.catch(() => {}).then(() => {
      if (shutdown.signal.aborted)
        return

      return restart()
    })
  }

  function scheduleRestart(delayMs = 100): void {
    if (shutdown.signal.aborted)
      return

    reloadPending = true
    if (restarting)
      return

    clearTimeout(restartTimer)
    restartTimer = setTimeout(restartFromSignal, delayMs)
  }

  function restartFromSignal(): void {
    void restart().catch((error) => {
      console.error('Dashboard restart failed:', error)

      if (!active && !shutdown.signal.aborted) {
        const now = Date.now()
        crashTimestamps = crashTimestamps.filter(ts => now - ts < 30_000)
        crashTimestamps.push(now)

        if (crashTimestamps.length <= 3) {
          const delayMs = CRASH_BACKOFF_MS[crashTimestamps.length - 1] ?? 3_000
          console.error(`No active dashboard worker; retrying recovery in ${delayMs}ms (${crashTimestamps.length}/3)...`)
          scheduleRestart(delayMs)
        }
        else {
          console.error(`Dashboard worker failed to recover after ${crashTimestamps.length} attempts in 30s. Stopping supervisor.`)
          stop(1)
        }
      }
    })
  }

  function handleSignal(): void {
    stop()
  }

  function stop(code = 0): void {
    shutdown.abort()
    finish(code)
  }

  const parentPid = process.ppid
  let parentWatch: ReturnType<typeof setInterval> | undefined

  if (process.env.STACKS_DEV_DETACH !== '1' && parentPid !== 1) {
    parentWatch = setInterval(() => {
      if (process.ppid !== parentPid || process.ppid === 1) {
        console.log(`  stacks saw the parent process (pid ${parentPid}) go away - stopping dashboard supervisor`)
        stop(0)
      }
    }, 2_000)
    parentWatch.unref?.()
  }

  process.once('SIGINT', handleSignal)
  process.once('SIGTERM', handleSignal)
  process.once('SIGHUP', handleSignal)

  try {
    publicPort = await relay.listening
    const initial = await startWorker()
    const ready = await promote(initial)
    readyDomain = ready.domain
    idle = createIdleExit(idleMs, stop)

    try {
      closeRestart = serveAppRestart(root, 'dashboard', enqueueExplicitRestart)
    }
    catch (error) {
      console.warn('Could not register the dashboard restart endpoint:', error)
    }

    if (process.platform !== 'win32')
      process.on('SIGUSR2', restartFromSignal)

    const coreRoot = storagePath('framework/core')

    for (const path of dashboardBackendWatchRoots()) {
      try {
        const isCoreRoot = path === coreRoot
        const watcher = watch(path, { recursive: true }, (_event, filename) => {
          const changed = filename ? String(filename) : ''
          if (isCoreRoot && changed && !isDashboardCoreSource(changed))
            return

          if (!changed || isDashboardBackendSource(changed))
            scheduleRestart()
        })
        watcher.on('error', (error) => {
          console.warn(`[dashboard] Backend source watcher error for ${path}:`, error)
        })
        watchers.push(watcher)
      }
      catch (error) {
        console.warn(`[dashboard] Could not watch backend source root ${path}:`, error)
      }
    }

    try {
      // Watch the project root directory (not the `.env` inode) so atomic
      // save-and-rename writes and newly created `.env` files keep firing.
      const envDirWatcher = watch(root, (_event, filename) => {
        if (filename && String(filename) === '.env')
          scheduleRestart()
      })
      envDirWatcher.on('error', () => { /* .env watching is best-effort */ })
      watchers.push(envDirWatcher)
    }
    catch { /* .env watching is best-effort */ }

    const localUrl = `http://127.0.0.1:${publicPort}`
    void startDashboardReverseProxy({ domain: ready.domain, address: `127.0.0.1:${publicPort}`, pid: process.pid, verbose }).then(async (started) => {
      if (!started || !ready.domain || !await dashboardHttpsAnswers(ready.domain, () => instance, { signal: shutdown.signal }) || shutdown.signal.aborted)
        return

      const url = `https://${ready.domain}`
      publish(instance!, url)
      browserUrl = url
      active?.child.send({ type: 'stacks:dashboard-url', url })
      console.log(`  Dashboard available at ${url}`)
    }).catch(error => console.warn('Could not publish the dashboard HTTPS address:', error))

    nativeWindowPromise = openDashboardNativeWindow(localUrl, verbose, shutdown.signal)
    void nativeWindowPromise.then(async (app) => {
      if (!app)
        return

      if (shutdown.signal.aborted) {
        await terminateProcessWithGrace(app)
        return
      }

      nativeWindow = app
      const code = await app.exited
      if (code === 0)
        stop()
      else if (!shutdown.signal.aborted)
        console.warn(`Native dashboard window exited with code ${code}. The dashboard is at ${browserUrl}.`)
    }).catch(error => console.warn('Could not open the native dashboard window:', error))

    return await finished
  }
  catch (error) {
    if (shutdown.signal.aborted)
      return await finished

    console.error('Could not start the dashboard:', error)
    return 1
  }
  finally {
    shutdown.abort()
    closeRestart?.()
    idle?.stop()
    if (parentWatch)
      clearInterval(parentWatch)
    if (restartTimer)
      clearTimeout(restartTimer)
    relay.stop()
    for (const watcher of watchers)
      watcher.close()
    const spawnedNative = nativeWindow ?? (nativeWindowPromise
      ? await Promise.race([
          nativeWindowPromise.catch(() => undefined),
          Bun.sleep(3_000).then(() => undefined),
        ])
      : undefined)

    if (!spawnedNative && nativeWindowPromise) {
      void nativeWindowPromise.then((lateApp) => {
        if (lateApp)
          void terminateProcessWithGrace(lateApp)
      }).catch(() => {})
    }

    await Promise.allSettled([
      ...[...workers].map(async (worker) => {
        worker.target.close()
        await worker.child.stop()
      }),
      ...(spawnedNative ? [terminateProcessWithGrace(spawnedNative)] : []),
      stopDashboardReverseProxy(readyDomain, verbose),
    ])
    clearProjectService(root, 'dashboard', process.pid)
    process.off('SIGINT', handleSignal)
    process.off('SIGTERM', handleSignal)
    process.off('SIGHUP', handleSignal)
    process.off('SIGUSR2', restartFromSignal)
  }
}
