/**
 * AnalyticsHQ Driver
 *
 * AnalyticsHQ (https://analyticshq.org) is the Stacks family's own
 * cookie-free analytics. The integration is one deferred script tag carrying
 * the site id; it beacons pageviews, outbound links, file downloads, Core Web
 * Vitals and custom events back to the host that served it.
 *
 * Custom events need no script from the page: any element carrying
 * `data-analyticshq-event="Name"` sends that event on click, with its other
 * `data-analyticshq-*` attributes as properties.
 *
 * `scriptUrl` points at a self-hosted instance or a verified custom domain.
 */

import type { AnalyticsHeadTag } from './shared'
import { renderHeadTags, validateScriptUrl } from './shared'

export interface AnalyticsHqConfig {
  /** The site id AnalyticsHQ minted (the `data-site` value in its snippet). */
  siteId: string
  /** Custom script URL, for a self-hosted instance or custom domain. */
  scriptUrl?: string
  /**
   * Count visitors who send Do Not Track or Global Privacy Control. They are
   * skipped by default. @default true
   */
  respectDnt?: boolean
  /** Report Core Web Vitals. @default true */
  vitals?: boolean
}

/** The hosted script, used when `scriptUrl` is not set. */
export const ANALYTICSHQ_DEFAULT_SCRIPT = 'https://analyticshq.org/script.js'

/** What the framework resolves for the driver, as opposed to what an app configures. */
export interface AnalyticsHqContext {
  /**
   * The environment the integration gate admitted. Written as
   * `data-environment`, which the tracker attaches to every pageview, custom
   * event and Web Vitals beacon (stacksjs/analyticshq#60). It is a label only:
   * whether the script is emitted at all was decided by the gate.
   */
  environment?: string
}

/**
 * Build the AnalyticsHQ head tags. Values are raw; escaping happens when the
 * tags are rendered.
 */
export function getAnalyticsHqHead(config: AnalyticsHqConfig, context: AnalyticsHqContext = {}): AnalyticsHeadTag[] {
  if (!config.siteId)
    return []

  const src = config.scriptUrl
    ? validateScriptUrl(config.scriptUrl, 'AnalyticsHQ scriptUrl')
    : ANALYTICSHQ_DEFAULT_SCRIPT

  const attributes: Record<string, string> = {
    'src': src,
    'data-site': config.siteId,
    'defer': '',
  }
  // Only the non-default spellings are written, so the tag matches the one the
  // AnalyticsHQ dashboard hands out.
  if (config.respectDnt === false)
    attributes['data-respect-dnt'] = 'false'
  if (config.vitals === false)
    attributes['data-vitals'] = 'false'
  if (context.environment)
    attributes['data-environment'] = context.environment

  return [['script', attributes]]
}

/**
 * Generate the AnalyticsHQ tracking script tag.
 */
export function generateAnalyticsHqScript(config: AnalyticsHqConfig): string {
  const tags = getAnalyticsHqHead(config)

  if (!tags.length)
    return ''

  return `<!-- Stacks AnalyticsHQ -->\n${renderHeadTags(tags)}`
}

export interface AnalyticsHqEventInput {
  /** The site id AnalyticsHQ minted (`ANALYTICSHQ_SITE_ID`). */
  siteId?: string
  /** Event name (e.g. `'Signup'`, `'Checkout Completed'`, or `'pageview'`). */
  event: string
  /** Page or endpoint URL associated with the event (e.g. `https://stacksjs.com/pricing`). */
  url?: string
  /** Optional referrer URL. */
  referrer?: string
  /** Custom properties (and optional `value`/`currency` for conversion revenue). */
  properties?: Record<string, string | number | boolean | null>
  /** Environment label attached to the event (defaults to `APP_ENV`). */
  environment?: string
  /** Optional UTM attribution fields. */
  utmSource?: string
  utmCampaign?: string
  /**
   * The desktop or mobile app sending this, for a site in app mode. The install
   * id is a UUID the app made and kept. A server leaves this out and sends the
   * site's read key instead.
   */
  app?: {
    installId: string
    version: string
    platform?: string
  }
}

export interface TrackAnalyticsHqOptions {
  /**
   * One of the site's read keys. Defaults to `ANALYTICSHQ_READ_KEY`, which
   * `buddy hq:connect analyticshq` writes. AnalyticsHQ drops what an HTTP
   * client sends without one, because it cannot tell a server from a script.
   */
  readKey?: string
  /** AnalyticsHQ origin. Defaults to `ANALYTICSHQ_URL` or `https://analyticshq.org`. */
  baseUrl?: string
  /** Allowed environments. When set, events outside this list are skipped. */
  environments?: readonly string[]
  /** Request timeout in milliseconds. Defaults to 5000. */
  timeoutMs?: number
  /** Custom fetch implementation for tests. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
}

export interface TrackAnalyticsHqResult {
  sent: boolean
  status?: number
  reason?: string
}

/**
 * Send a server-side custom event or conversion beacon to AnalyticsHQ (`POST /collect`).
 *
 * Non-throwing by construction: analytics failures never interrupt a request or job.
 */
export async function trackAnalyticsHqEvent(
  input: AnalyticsHqEventInput,
  options: TrackAnalyticsHqOptions = {},
): Promise<TrackAnalyticsHqResult> {
  const siteId = (input.siteId ?? process.env.ANALYTICSHQ_SITE_ID ?? '').trim()
  if (!siteId)
    return { sent: false, reason: 'missing_site_id' }

  const event = input.event?.trim()
  if (!event)
    return { sent: false, reason: 'missing_event' }

  const environment = (input.environment ?? process.env.APP_ENV ?? 'local').trim()
  if (options.environments && !options.environments.includes(environment))
    return { sent: false, reason: 'environment_excluded' }

  const baseUrl = (options.baseUrl || process.env.ANALYTICSHQ_URL || 'https://analyticshq.org').replace(/\/+$/, '')
  const readKey = (options.readKey ?? process.env.ANALYTICSHQ_READ_KEY ?? '').trim()
  // A declared app client identifies itself. Anything else needs the key:
  // without it AnalyticsHQ answers 204 and stores nothing, so sending would
  // only report a success that did not happen.
  if (!readKey && !input.app)
    return { sent: false, reason: 'missing_read_key' }

  const send = options.fetch ?? ((target: string, init?: RequestInit) => fetch(target, init))

  const payload: Record<string, unknown> = {
    s: siteId,
    e: event,
    ...(input.url ? { u: input.url } : {}),
    ...(input.referrer ? { r: input.referrer } : {}),
    ...(input.properties ? { p: input.properties } : {}),
    ...(environment ? { environment } : {}),
    ...(input.utmSource ? { utm_source: input.utmSource } : {}),
    ...(input.utmCampaign ? { utm_campaign: input.utmCampaign } : {}),
    ...(input.app
      ? {
          app: {
            id: input.app.installId,
            version: input.app.version,
            ...(input.app.platform ? { os: input.app.platform } : {}),
          },
        }
      : {}),
  }

  try {
    const response = await send(`${baseUrl}/collect`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(input.app ? {} : { Authorization: `Bearer ${readKey}` }),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
    })
    return response.ok
      ? { sent: true, status: response.status }
      : { sent: false, status: response.status, reason: `http_${response.status}` }
  }
  catch (error) {
    return { sent: false, reason: error instanceof Error ? error.message : String(error) }
  }
}
