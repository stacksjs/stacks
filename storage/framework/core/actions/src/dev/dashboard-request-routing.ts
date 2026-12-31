export interface DashboardAllowedOriginOptions {
  port: number
  listenerPort?: number
  originUrl?: string | null
  browserUrl?: string | null
  domain?: string | null
}

function addOrigin(origins: Set<string>, value: string | null | undefined): void {
  if (!value)
    return

  try {
    origins.add(new URL(value).origin)
  }
  catch {
    // Ignore malformed origin values
  }
}

export function resolveAllowedDashboardOrigins(options: DashboardAllowedOriginOptions): string[] {
  const origins = new Set<string>([
    `http://localhost:${options.port}`,
    `http://127.0.0.1:${options.port}`,
    `http://[::1]:${options.port}`,
  ])

  if (options.listenerPort && options.listenerPort !== options.port) {
    origins.add(`http://localhost:${options.listenerPort}`)
    origins.add(`http://127.0.0.1:${options.listenerPort}`)
    origins.add(`http://[::1]:${options.listenerPort}`)
  }

  addOrigin(origins, options.originUrl)
  addOrigin(origins, options.browserUrl)

  if (options.domain) {
    addOrigin(origins, `https://${options.domain}`)
    addOrigin(origins, `http://${options.domain}:${options.port}`)
  }

  return [...origins]
}

export function isAllowedDashboardHost(request: Request, allowedOrigins: readonly string[]): boolean {
  let host = request.headers.get('host')?.trim()

  if (!host) {
    try {
      host = new URL(request.url).host
    }
    catch {
      return false
    }
  }

  const normalizedHost = host.toLowerCase()
  return allowedOrigins.some((origin) => {
    try {
      return new URL(origin).host.toLowerCase() === normalizedHost
    }
    catch {
      return false
    }
  })
}

export function shouldDelegateDashboardRequest(pathname: string, method: string): boolean {
  // The dev server's own routes: the config editor, the browser bundles, and
  // the project switcher (`dashboard-projects.ts`), whose writes are POSTs
  // that must not fall through to the application's router below.
  if (pathname.startsWith('/api/config/') || pathname.startsWith('/__deps/') || pathname.startsWith('/__buddy/'))
    return false
  if (pathname.startsWith('/api/'))
    return true
  if (pathname.startsWith('/auth/') || pathname === '/me' || pathname === '/me/data-export' || pathname === '/two-factor' || pathname === '/up' || pathname.startsWith('/payments/'))
    return true

  const normalizedMethod = method.toUpperCase()
  return normalizedMethod !== 'GET' && normalizedMethod !== 'HEAD'
}
