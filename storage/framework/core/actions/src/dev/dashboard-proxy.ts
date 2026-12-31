/**
 * How `dashboard.<domain>` gets served in development.
 *
 * - `parent-managed`: `buddy dev` started us and already owns rpx, TLS and the
 *   :443 daemon. A second proxy here would fight it for the port and break
 *   routing for the other hosts (app, docs, api).
 * - `daemon-route`: a shared rpx daemon is already serving :443, so publishing a
 *   registry route is both sufficient and all an unprivileged process can do.
 *   Starting an in-process proxy instead could not bind :443, and rpx would
 *   settle on some high port that the pretty URL never reaches.
 * - `origin-only`: no custom domain or working proxy. The local HTTP server
 *   stays available. `buddy setup:ssl` owns privileged HTTPS setup.
 */
import { lookup } from 'node:dns/promises'
import { connect, isIP } from 'node:net'
import process from 'node:process'
import { getCACertificates } from 'node:tls'

export type DashboardProxyStrategy = 'parent-managed' | 'daemon-route' | 'origin-only'

/**
 * `dashboard.<host>` for APP_URL's host, or null when the dashboard is only
 * served on localhost: no custom host, or `localhostOnly`, which is
 * `STACKS_DEV_LOCALHOST=1`, the opt-out `buddy dev` already honours. Without
 * it a standalone `buddy dev:dashboard` asked for sudo before it would serve,
 * even when told to stay on localhost.
 */
export function resolveDashboardDomain(appUrl: string, localhostOnly = false, dashboardUrl?: string): string | null {
  const override = dashboardUrl?.trim()
  if (localhostOnly || !(override || appUrl).trim())
    return null

  try {
    const value = (override || appUrl).trim()
    if (!value.includes('://') && /^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(value))
      return null

    const url = new URL(value.includes('://') ? value : `http://${value}`)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      return null

    const hostname = url.hostname.toLowerCase().replace(/\.$/, '')
    // URL keeps IPv6 brackets and canonicalizes abbreviated IPv4 addresses.
    // Neither is a DNS base to which a dashboard subdomain can be attached.
    if (hostname === 'localhost' || isIP(hostname.replace(/^\[|\]$/g, '')))
      return null
    if (!hostname || !hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)))
      return null
    if (override && (url.port || url.pathname !== '/' || url.search || url.hash))
      return null

    return override ? hostname : `dashboard.${hostname}`
  }
  catch {
    return null
  }
}

export const dashboardReadyPath = '/__buddy/dashboard-ready'
export const dashboardReadyHeader = 'x-stacks-dashboard'
export const dashboardPendingHeader = 'x-stacks-dashboard-pending'

export function dashboardOriginUrl(domain: string | null, port: number): string {
  return `http://${domain?.endsWith('.localhost') ? domain : '127.0.0.1'}:${port}`
}

/** Only advertise a route that serves this dashboard through trusted HTTPS. */
export async function dashboardHttpsAnswers(
  domain: string,
  expectedInstance: string | (() => string | undefined),
  options: { signal?: AbortSignal, attempts?: number, delayMs?: number } = {},
): Promise<boolean> {
  try {
    if (options.signal?.aborted)
      return false

    if (!domain.endsWith('.localhost')) {
      const addresses = await Promise.race([lookup(domain, { all: true }), Bun.sleep(350).then(() => [])])
      if (!addresses.length || addresses.some(({ address }) => address !== '::1' && !/^(?:::ffff:)?127\./.test(address)))
        return false
    }

    const ca = [...getCACertificates('default'), ...getCACertificates('system')]
    const managed = process.env.STACKS_PROXY_MANAGED === '1'
    const attempts = options.attempts ?? (managed ? 12 : 2)
    const delayMs = options.delayMs ?? (managed ? 250 : 125)
    // The registry watcher can pick the new route up just after the origin listens.
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (options.signal?.aborted)
        return false

      const targetInstance = typeof expectedInstance === 'function' ? expectedInstance() : expectedInstance
      if (!targetInstance)
        return false

      const requestSignal = options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(350)])
        : AbortSignal.timeout(350)
      const response = await fetch(`https://${domain}${dashboardReadyPath}`, {
        method: 'HEAD',
        redirect: 'error',
        signal: requestSignal,
        tls: { ca },
      }).catch(() => null)
      const currentInstance = typeof expectedInstance === 'function' ? expectedInstance() : expectedInstance
      if (response?.ok && currentInstance && response.headers.get(dashboardReadyHeader) === currentInstance)
        return true

      if (attempt < attempts - 1)
        await Bun.sleep(delayMs)
    }

    return false
  }
  catch {
    return false
  }
}

export interface DashboardProxyProbes {
  /** `buddy dev` sets STACKS_PROXY_MANAGED before spawning the dashboard. */
  proxyManagedExternally: boolean
  /** Whether rpx's pid file points at a live daemon. */
  isDaemonRunning: () => Promise<boolean>
  /** Whether anything actually answers on :443 - a live pid file is not proof. */
  httpsPortAnswers: () => Promise<boolean>
}

export async function resolveDashboardProxyStrategy(
  dashboardDomain: string | null,
  probes: DashboardProxyProbes,
): Promise<DashboardProxyStrategy> {
  if (!dashboardDomain)
    return 'origin-only'

  if (probes.proxyManagedExternally)
    return 'parent-managed'

  // A daemon that registered a pid but never elevated leaves :443 unbound, and
  // handing it a route would publish a URL nothing serves. Both have to hold.
  if (await probes.isDaemonRunning() && await probes.httpsPortAnswers())
    return 'daemon-route'

  return 'origin-only'
}

/** Whether anything is listening on `port` of the loopback interface. */
function portAnswers(port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: '127.0.0.1' })
    let settled = false
    const finish = (answered: boolean): void => {
      if (settled)
        return

      settled = true
      clearTimeout(timer)
      try { socket.destroy() }
      catch { /* already gone */ }
      resolve(answered)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref?.()
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/**
 * Publish `dashboard.<domain>` on the shared rpx daemon.
 *
 * The daemon is root-owned and already holds :443 for every dev host, so a
 * route is all this process can (and needs to) contribute. The entry carries
 * this pid, which is how the daemon garbage-collects it when the dashboard
 * stops.
 */
async function registerWithRpxDaemon(domainToServe: string, dashboardAddress: string, pid: number, verbose: boolean): Promise<boolean> {
  const { writeEntry } = await import('@stacksjs/rpx')

  await writeEntry({
    id: `${domainToServe}-dashboard`,
    from: dashboardAddress,
    to: domainToServe,
    cwd: process.cwd(),
    createdAt: new Date().toISOString(),
    pid,
  }, undefined, verbose)

  return true
}

/** Publish the dashboard URL through the proxy already managed by Buddy or rpx. */
export async function startDashboardReverseProxy(options: {
  domain: string | null
  address: string
  pid: number
  verbose: boolean
}): Promise<boolean> {

  const { domain: dashboardDomain, address: dashboardAddress, pid, verbose } = options
  if (!dashboardDomain) return false

  try {
    const strategy = await resolveDashboardProxyStrategy(dashboardDomain, {
      proxyManagedExternally: Boolean(process.env.STACKS_PROXY_MANAGED),
      isDaemonRunning: async () => (await import('@stacksjs/rpx')).isDaemonRunning(),
      httpsPortAnswers: () => portAnswers(443),
    })

    if (strategy === 'origin-only')
      return false

    // `buddy dev` owns the proxy and publishes its routes when the ports are ready.
    if (strategy === 'parent-managed')
      return true

    return await registerWithRpxDaemon(dashboardDomain, dashboardAddress, pid, verbose)
  }
  catch (error) {
    if (verbose) console.log(`  Proxy: ${error}`)
    return false
  }
}

/** Remove a standalone dashboard's rpx daemon route on clean shutdown. */
export async function stopDashboardReverseProxy(domain: string | null, verbose = false): Promise<void> {
  if (!domain || process.env.STACKS_PROXY_MANAGED)
    return

  try {
    const rpx = await import('@stacksjs/rpx') as { removeEntry?: (id: string, dir?: string, verbose?: boolean) => Promise<void> }
    await rpx.removeEntry?.(`${domain}-dashboard`, undefined, verbose)
  }
  catch {
    // Best-effort cleanup; the daemon also prunes dead PIDs.
  }
}
