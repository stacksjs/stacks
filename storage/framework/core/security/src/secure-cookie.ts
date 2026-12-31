import { config } from '@stacksjs/config/core-runtime'

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'localhost'
    || host.endsWith('.localhost')
    || host === '127.0.0.1'
    || host === '0.0.0.0'
    || host === '::1'
    || host === '[::1]'
}

/**
 * Whether a cookie should carry `Secure`, decided from what the app
 * demonstrably is rather than what its environment is called.
 *
 * The old rule was "Secure unless APP_ENV looks development-ish", and it
 * failed open: `.env.example` ships `APP_ENV=development`, so an HTTPS
 * deployment that never changed the env name served its session token
 * without `Secure` (stacksjs/stacks#2275). Now the URL decides:
 *
 * - an `https://` app URL is always Secure
 * - a plain-HTTP or scheme-less URL drops Secure only on a loopback host
 *   (localhost, `*.localhost`, 127.0.0.1) — the one place plain HTTP is a
 *   development reality rather than a misconfiguration
 * - with no URL configured at all, only the unambiguous `local` / `dev`
 *   environment names opt out; `development` no longer does
 *
 * The sign-in cookie, the social sign-in flow and the maintenance bypass all
 * ask here, so one of them cannot stay readable on plain HTTP.
 */
export function shouldSecureCookie(
  app: { url?: unknown, env?: unknown } = config.app ?? {},
): boolean {
  const rawUrl = String(app?.url ?? process.env.APP_URL ?? '').trim()

  if (rawUrl) {
    try {
      const url = new URL(rawUrl.includes('://') ? rawUrl : `http://${rawUrl}`)
      if (url.protocol === 'https:')
        return true

      return !isLoopbackHost(url.hostname)
    }
    catch {
      // An unparseable URL says nothing either way; fall through to the env.
    }
  }

  const environment = String(app?.env ?? process.env.APP_ENV ?? '')
  return !(environment === 'local' || environment === 'dev')
}
