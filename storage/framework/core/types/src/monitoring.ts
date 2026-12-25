/**
 * **Monitoring Options**
 *
 * Top-level feature gate for the monitoring bundle (Error model +
 * error-tracking views and actions). Stays inert at boot when `enabled`
 * is `false`.
 */
export interface ErrorReportUser {
  id?: string | number
  email?: string
  username?: string
  ip_address?: string
  [key: string]: unknown
}

export interface ErrorReportContext {
  requestId?: string
  url?: string
  method?: string
  userId?: string | number
  ip?: string
  userAgent?: string
  status?: number
  label?: string
  /** Indexable key/value tags attached to error reports (e.g. `{ team: '42' }`). */
  tags?: Record<string, string>
  /** Authenticated user context attached to error reports. */
  user?: ErrorReportUser | null
  [key: string]: unknown
}

export interface ErrorReport {
  error: Error
  context?: ErrorReportContext
}

/**
 * A synchronous error-reporting destination.
 *
 * Network reporters buffer in `report()` and drain in `flush()`, so an error
 * path never waits on another service or trades the original failure for a
 * reporting failure.
 */
export interface ErrorReporter {
  name: string
  report: (event: ErrorReport) => void
  flush?: () => Promise<void>
}

/** BugHQ delivery configured through `config/monitoring.ts`. */
export interface BugHqMonitoringOptions {
  /** Public project ingest key. An empty key and empty DSN disable reporting. */
  key?: string
  /** DSN containing the host, key and project. */
  dsn?: string
  /** Ingest origin for a self-hosted BugHQ instance. */
  host?: string
  /** Project id when it is not encoded in a DSN. */
  project?: string
  /** Release identifier attached to every error. */
  release?: string
  /** Master switch. The environment allowlist still applies when true. */
  enabled?: boolean
  /** Environment labels permitted to transmit. */
  environments?: readonly string[]
  /** Fraction of errors delivered, from zero to one. */
  sampleRate?: number
  /** Window in milliseconds for suppressing identical errors. */
  dedupeMs?: number
  /** Delivery retries after the initial request. */
  maxRetries?: number
  /** Maximum time `flush()` waits for in-flight requests. */
  flushTimeout?: number
}

/**
 * Browser error reporting to BugHQ configured under `monitoring.browser.bughq`
 * in `config/monitoring.ts` (stacksjs/stacks#3727).
 *
 * Only the public browser ingest key or DSN declared here ever reaches
 * rendered HTML — the server key (`monitoring.bughq.key` / `BUGHQ_KEY`) and
 * private tokens (`BUGHQ_READ_KEY`, `BUGHQ_UPLOAD_TOKEN`) are never inherited
 * or exposed to browser pages.
 */
export interface BrowserBugHqMonitoringOptions {
  /** Public browser project ingest key (e.g. `env.BUGHQ_BROWSER_KEY`). Never falls back to server `BUGHQ_KEY`. */
  key?: string
  /** Public browser DSN (`https://<public-key>@<host>/<project>`). Never falls back to server `BUGHQ_DSN`. */
  dsn?: string
  /** Ingest origin for a self-hosted BugHQ instance. Defaults to `https://bughq.org`. */
  host?: string
  /** Project id when not encoded in `dsn`. */
  project?: string
  /** Release identifier attached to every browser event. Defaults to `BUGHQ_RELEASE` or `APP_RELEASE` / `.stacks-release`. */
  release?: string
  /** Master switch. The environment allowlist still applies when true. */
  enabled?: boolean
  /** Environment labels permitted to inject and transmit. Defaults to `['production', 'staging']`. */
  environments?: readonly string[]
  /** Path patterns excluded from automatic injection (e.g. `['/dashboard/**']`). Defaults to `[]`. */
  except?: readonly string[]
  /** Fraction of browser events delivered, from zero to one. */
  sampleRate?: number
  /** Window in milliseconds for suppressing identical errors. */
  dedupeMs?: number
  /** Maximum breadcrumbs retained per event. */
  maxBreadcrumbs?: number
  /** Promote same-origin `console.error` calls with a label to issues. Default `false`. */
  captureConsole?: boolean
  /** Browser breadcrumb auto-instrumentation channels. Defaults to `{ fetch: true, xhr: true, navigation: true }`. */
  autoInstrument?: boolean | {
    console?: boolean
    fetch?: boolean
    xhr?: boolean
    dom?: boolean
    navigation?: boolean
  }
  /** Extra error type/message patterns to drop (merged with built-in noise filters unless `defaultNoiseFilters: false`). */
  ignoreErrors?: ReadonlyArray<string | RegExp>
  /** Extra script URL patterns to drop (merged with built-in extension filters unless `defaultNoiseFilters: false`). */
  denyUrls?: ReadonlyArray<string | RegExp>
  /** Only report errors whose URL or stack matches one of these patterns. */
  allowUrls?: ReadonlyArray<string | RegExp>
  /** Apply built-in browser noise filters (browser extensions, aborted fetches, ResizeObserver noise). Default `true`. */
  defaultNoiseFilters?: boolean
  /** Additional sensitive field keys or RegExp patterns scrubbed from browser events and breadcrumbs. */
  scrubKeys?: ReadonlyArray<string | RegExp>
  /** Redact form input text and form/body payloads in breadcrumbs and events. Default `true`. */
  scrubForms?: boolean
  /** Send once-a-day SDK check-in heartbeat. Default `true`. */
  heartbeat?: boolean
  /** Queue undelivered events in `localStorage` while offline and replay when back online. Default `true`. */
  offline?: boolean | {
    maxEvents?: number
    maxAgeHours?: number
  }
  /**
   * Static tags attached to every browser event (the page route is always
   * attached as `route`). A page adds its own, such as the signed-in team,
   * with `<meta name="monitoring:tag:team" content="42">`.
   */
  tags?: Record<string, string>
  /**
   * Upload JavaScript source maps to BugHQ when `BUGHQ_UPLOAD_TOKEN` is set:
   * those of built files during `buddy deploy`, and those of the scripts stx
   * builds for its pages from the running app, which needs the token in its
   * environment. `.map` files are never served publicly.
   * Defaults to `true` when browser BugHQ is configured.
   */
  uploadSourceMaps?: boolean
}

export interface BrowserMonitoringOptions {
  /** Built-in BugHQ browser error reporting for stx pages. */
  bughq?: BrowserBugHqMonitoringOptions
}

export interface MonitoringOptions {
  enabled?: boolean
  /** Optional deploy-target gate, e.g. `['production']`. */
  env?: string[]
  /** Built-in remote error reporter (server-side). */
  bughq?: BugHqMonitoringOptions
  /** Browser error reporting automatically loaded into stx pages. */
  browser?: BrowserMonitoringOptions
  /** Additional destinations for handled and unhandled exceptions. */
  reporters?: ErrorReporter[]
}

export type MonitoringConfig = Partial<MonitoringOptions>
