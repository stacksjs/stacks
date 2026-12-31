/**
 * What a page Content-Security-Policy has to allow for the tag `injectHead`
 * adds.
 *
 * The stx servers write both the tag and, with `server.security.csp` on, the
 * policy. The policy's defaults are `script-src 'self'` and `connect-src
 * 'self'`, so the framework's own `<script
 * src="https://analyticshq.org/script.js">` was refused by the framework's
 * own header, and so was the beacon it sends. No error reached the app: the
 * page rendered, and the dashboard stayed empty.
 *
 * The servers now add these sources to the policy at boot
 * (`allowCspSources` in `@stacksjs/server`), on the paths that get the tag.
 *
 * Sources rather than a nonce on the tag, for three reasons:
 *
 * - There is often no nonce to give. The policy names one only when the page
 *   sent `X-CSP-Nonce`, which stx does from 0.2.1035 when the app sets
 *   `csp.useNonce` in `stx.config.ts`, or when the app turned on
 *   `stampHtmlNonces`. Under plain `csp: true` nothing on the page has one,
 *   and the tag has to load there too.
 * - A nonce makes the response `private, no-store`. The injected page is the
 *   same for every visitor so that a shared cache can serve it, and a policy
 *   that names an origin keeps it that way.
 * - A nonce covers the script and not its beacon: `connect-src` needs the
 *   report origin either way.
 *
 * An inline tag (Google Analytics' bootstrap, the self-hosted tracker) has no
 * origin to name, so it is allowed by the SHA-256 of its body, which is fixed
 * by the config and known at boot.
 */

import type { AnalyticsConfig } from '@stacksjs/types'
import { createHash } from 'node:crypto'
import { getAnalyticsHead } from './registry'

export type AnalyticsCspDirective = 'script-src' | 'connect-src'

/** Sources by directive: `{ 'script-src': [...], 'connect-src': [...] }`. */
export type AnalyticsCspSources = Partial<Record<AnalyticsCspDirective, string[]>>

export type CspSha256Source = `'sha256-${string}'`

/**
 * Where gtag.js reports, from Google's Content Security Policy guide for
 * Google Analytics 4. Its image fallback is covered by the page policy's
 * `img-src https:`.
 */
const GOOGLE_ANALYTICS_CONNECT: readonly string[] = [
  'https://*.google-analytics.com',
  'https://*.analytics.google.com',
  'https://*.googletagmanager.com',
]

/** The origin of an absolute http(s) URL. A root-relative one is the page's own origin and needs nothing. */
function originOf(url: string | undefined): string | undefined {
  if (!url || !/^https?:\/\//i.test(url))
    return undefined

  try {
    return new URL(url).origin
  }
  catch {
    return undefined
  }
}

/** The source that allows one inline script: the hash of its body, as CSP writes it. */
export function inlineScriptCspSource(body: string): CspSha256Source {
  return `'sha256-${createHash('sha256').update(body).digest('base64')}'`
}

/**
 * The sources the injected tag needs, or `{}` when there is no tag to allow:
 * `injectHead` off, analytics off or gated out of this environment, or a
 * driver that is not configured. Built from the same `getAnalyticsHead()` the
 * injection uses, so the policy allows what the page carries and nothing else.
 *
 * - `script-src`: each external script's origin, and each inline script's hash.
 * - `connect-src`: where the tracker reports. AnalyticsHQ, Fathom and
 *   Plausible report to the host that served the script; the self-hosted
 *   tracker reports to `apiEndpoint`; Google Analytics has its own hosts.
 */
export function analyticsCspSources(config: AnalyticsConfig | undefined): AnalyticsCspSources {
  if (config?.injectHead !== true)
    return {}

  let tags: ReturnType<typeof getAnalyticsHead>

  try {
    tags = getAnalyticsHead(config)
  }
  catch {
    // A misconfigured driver injects nothing, so there is nothing to allow.
    return {}
  }

  if (tags.length === 0)
    return {}

  const scripts = new Set<string>()
  const connects = new Set<string>()

  for (const [tag, attributes] of tags) {
    if (tag.toLowerCase() !== 'script')
      continue

    if (attributes.src) {
      const origin = originOf(attributes.src)

      if (origin) {
        scripts.add(origin)
        connects.add(origin)
      }
    }
    else if (attributes.innerHTML) {
      scripts.add(inlineScriptCspSource(attributes.innerHTML))
    }
  }

  const driver = config.driver ?? 'analyticshq'

  if (driver === 'self-hosted') {
    const api = originOf(config.drivers?.selfHosted?.apiEndpoint)
    if (api)
      connects.add(api)
  }

  if (driver === 'google-analytics') {
    for (const host of GOOGLE_ANALYTICS_CONNECT)
      connects.add(host)
  }

  const sources: AnalyticsCspSources = {}
  if (scripts.size > 0)
    sources['script-src'] = [...scripts]
  if (connects.size > 0)
    sources['connect-src'] = [...connects]
  return sources
}
