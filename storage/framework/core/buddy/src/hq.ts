import type { HqUnavailable } from '@stacksjs/hq/client'
import type { HqServiceName, HqServicesConfig } from '@stacksjs/types'
import type { RouteManifest } from '@stacksjs/hq/route-manifest'
import type { HqServiceDefinition } from '@stacksjs/hq/registry'
import { resolveEnvFile } from '@stacksjs/env'
import { HQ_SERVICE_ENV_KEYS, HQ_SERVICE_NAMES, HQ_SERVICE_REGISTRY } from '@stacksjs/hq/registry'
import { createHqClient } from '@stacksjs/hq/client'
import { describeRouteSync, syncRoutes } from './hq-routes'

/**
 * What `buddy hq:connect` and `buddy hq:status` do, kept apart from the
 * command file so it runs against a fake service in tests: everything that
 * touches the network, the browser, the clock, the terminal or `.env` arrives
 * through `HqCliDeps`.
 *
 * One rule governs the output: a key is never printed. Keys go from the
 * service's answer into `writeEnv` and into request headers, and nowhere else.
 */

/** What `hq:connect` and `hq:status` need to know about a service: its registry entry (stacksjs/stacks#3563). */
export type HqServiceDescriptor = HqServiceDefinition

/** Every service's descriptor, from `@stacksjs/hq/registry`. */
export const HQ_SERVICES: Record<HqServiceName, HqServiceDescriptor> = HQ_SERVICE_REGISTRY

export { HQ_SERVICE_NAMES }

/**
 * Every env key that is an app's connection to an HQ service: the keys
 * `hq:connect` writes, and the settings config/services.ts, config/logging.ts
 * and config/monitoring.ts read beside them.
 *
 * They are the app's own, even on a box where the service is a tenant too. A
 * deploy keeps a tenant's prefixed keys out of other projects' sites, and
 * without this list it took an app's `BUGHQ_KEY` for BugHQ's own secret.
 */
export const HQ_CONNECTION_ENV_KEYS: readonly string[] = HQ_SERVICE_ENV_KEYS

/** The services `hq:connect` asks when none is named: the two that have shipped the contract. */
export const HQ_DEFAULT_SERVICES: HqServiceName[] = ['bughq', 'loghq']

export interface HqCliDeps {
  /**
   * What a service needs done on this side once it is connected, beyond
   * keeping its keys. CommsHQ's is the app's sending domain: the records that
   * let mail come from the app's own address. Must not throw.
   */
  afterConnect?: (service: HqServiceName, url: string, grant: { ingestKey?: string, readKey?: string, project?: { id: string, name: string } }) => Promise<void>
  fetch: (input: string, init?: RequestInit) => Promise<Response>
  print: (line: string) => void
  /** Open a URL in the person's browser. May do nothing (no display, CI). */
  open: (url: string) => void | Promise<void>
  /** Resolves after `ms`, or as soon as `signal` aborts. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  now: () => number
  /**
   * Persist entries to `.env`, or to `.env.<environment>` when one is named.
   * Must not echo a value.
   */
  writeEnv: (entries: Record<string, string>, environment?: string) => Promise<void>
  /** Whether the app has this env file (`.env.production`). Left out, none is assumed. */
  envFileExists?: (file: string) => boolean
  /** Aborts when the person cancels (Ctrl+C). */
  signal?: AbortSignal
}

export interface HqConnectOptions {
  /** The app's name; the service creates or reuses a project under it. */
  app: string
  /**
   * The environment whose env file gets the keys too (`production` for
   * `.env.production`).
   *
   * `.env` is what the dev server reads and a deploy never does: a deploy
   * loads `.env.<environment>`, and the BugHQ reporter, the LogHQ transport and
   * the CommsHQ mail driver only run in production and staging. Keys written
   * to `.env` alone leave a deployed app reporting nothing, with no error.
   */
  environment?: string
  open?: boolean
  verify?: boolean
  /** How long to wait for the approval. Default ten minutes, which is how long a code lives. */
  timeoutMs?: number
  /** Default two seconds. The services allow about two polls a second. */
  pollIntervalMs?: number
  /** Preselect the inbox check on one approval. Never send billing credentials to Buddy. */
  bundle?: boolean
  /** How many times, a second apart, to look for a test record before calling the read a failure. */
  readAttempts?: number
  /**
   * The app's routes, for StatusHQ to check once it is connected. Asked for
   * only when StatusHQ connects, as collecting them loads the whole router.
   * Left out, a connect to StatusHQ sends no routes.
   */
  routes?: () => Promise<RouteSyncInput>
}

/** What a route sync is told about the app. */
export interface RouteSyncInput {
  /** Where the app is served: its APP_URL. */
  baseUrl: string
  manifest: RouteManifest
}

export type HqConnectStatus
  = | 'connected'
  /** The service answered 404 on the connect route: it has not shipped the contract. */
    | 'unavailable'
    | 'unreachable'
    | 'expired'
    | 'timeout'
    | 'cancelled'
    | 'failed'

export type HqCheck = 'pass' | 'fail' | 'skipped'

export interface HqConnectOutcome {
  service: HqServiceName
  status: HqConnectStatus
  /** Why, in words for the person at the terminal. Never contains a key. */
  detail?: string
  project?: string
  dashboardUrl?: string
  send: HqCheck
  read: HqCheck
}

export interface HqConnectResult {
  outcomes: HqConnectOutcome[]
  /** False when a service that has the contract could not be connected or verified. */
  ok: boolean
}

interface Grant {
  project: { id: string, name: string }
  /** Empty on a licence grant. */
  ingestKey: string
  readKey: string
  /** Set by a licence-only service, in place of the two keys. */
  licenseKey?: string
  dashboardUrl: string
}

const REQUEST_TIMEOUT_MS = 10_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function origin(url: string): string {
  return url.replace(/\/+$/, '')
}

/** An http(s) URL, or null. A path is resolved against `base`, which is how a service may spell its own pages. */
function httpUrl(value: unknown, base?: string): string | null {
  if (typeof value !== 'string' || !value)
    return null

  try {
    const url = new URL(value, base)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null
  }
  catch {
    return null
  }
}

/**
 * The approved answer, as the kind of grant this service is known to give.
 *
 * A service that takes a licence must send one and a service that takes keys
 * must send both, so a mismatched answer is refused rather than half written.
 */
function toGrant(body: Record<string, unknown>, base: string, licensed: boolean): Grant | null {
  const project = body.project
  if (!isRecord(project) || project.id == null)
    return null

  if (licensed) {
    if (typeof body.licenseKey !== 'string' || !body.licenseKey)
      return null

    return {
      project: { id: String(project.id), name: String(project.name ?? project.id) },
      ingestKey: '',
      readKey: '',
      licenseKey: body.licenseKey,
      dashboardUrl: httpUrl(body.dashboardUrl, base) ?? '',
    }
  }

  if (typeof body.ingestKey !== 'string' || typeof body.readKey !== 'string')
    return null
  if (!body.ingestKey || !body.readKey)
    return null

  return {
    project: { id: String(project.id), name: String(project.name ?? project.id) },
    ingestKey: body.ingestKey,
    readKey: body.readKey,
    dashboardUrl: httpUrl(body.dashboardUrl, base) ?? '',
  }
}

/** A request that gives up after ten seconds, or at once when the person cancels. */
async function request(deps: HqCliDeps, url: string, init: RequestInit = {}): Promise<Response | null> {
  const signals = [AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(deps.signal ? [deps.signal] : [])]

  try {
    return await deps.fetch(url, { ...init, signal: AbortSignal.any(signals) })
  }
  catch {
    return null
  }
}

function retryAfterMs(response: Response, fallback: number): number {
  const seconds = Number(response.headers.get('retry-after'))
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 60) * 1000 : fallback
}

/** Normalise what was typed after `hq:connect` into service names, or say which one is unknown. */
export function resolveHqServices(requested: readonly string[], fallback: HqServiceName[] = HQ_DEFAULT_SERVICES): { services: HqServiceName[] } | { error: string } {
  const names = requested.map(name => name.trim().toLowerCase()).filter(Boolean)
  if (!names.length)
    return { services: [...fallback] }

  const unknown = names.filter(name => !(name in HQ_SERVICES))
  if (unknown.length)
    return { error: `Unknown service: ${unknown.join(', ')}. Choose from ${HQ_SERVICE_NAMES.join(', ')}.` }

  return { services: [...new Set(names)] as HqServiceName[] }
}

async function connectOne(service: HqServiceName, url: string, options: HqConnectOptions, deps: HqCliDeps): Promise<{ outcome: HqConnectOutcome, grant?: Grant }> {
  const { label } = HQ_SERVICES[service]
  const base = origin(url)
  const outcome = (status: HqConnectStatus, detail?: string): { outcome: HqConnectOutcome } =>
    ({ outcome: { service, status, detail, send: 'skipped', read: 'skipped' } })

  const started = await request(deps, `${base}/api/cli/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({ app: options.app }),
  })
  if (deps.signal?.aborted)
    return outcome('cancelled', 'cancelled')
  if (!started)
    return outcome('unreachable', `could not reach ${base}`)
  if (started.status === 404 || started.status === 405)
    return outcome('unavailable', 'not available yet')
  if (started.status === 429)
    return outcome('failed', 'too many requests, try again in a minute')
  if (!started.ok)
    return outcome('failed', `the service answered ${started.status}`)

  const body = await started.json().catch(() => null)
  const code = isRecord(body) && typeof body.code === 'string' && /^[\w-]{16,128}$/.test(body.code) ? body.code : null
  let approveUrl = isRecord(body) ? httpUrl(body.approveUrl, base) : null
  if (!code || !approveUrl)
    return outcome('failed', 'the service answered something that is not a connect code')

  if (options.bundle && !new URL(approveUrl).hash) {
    // A fragment selects a visible checkbox. It grants no authority and never enters server logs.
    approveUrl += '#bundle'
    deps.print('Check the bundle option on the approval page and confirm the private link in your billing inbox.')
  }

  const confirmCode = isRecord(body) && typeof body.confirmCode === 'string' && /^[\w-]{1,32}$/.test(body.confirmCode) ? body.confirmCode : null

  deps.print('')
  deps.print(`${label}: approve this connection in your browser`)
  deps.print(`  ${approveUrl}`)
  if (confirmCode)
    deps.print(`  Confirmation code: ${confirmCode} (type it on that page)`)
  deps.print('  If the page asks you to sign in, sign in and open the link again.')
  deps.print('  Waiting for approval. Press Ctrl+C to cancel.')

  if (options.open !== false) {
    try {
      await deps.open(approveUrl)
    }
    catch { /* the URL is on screen; opening it is a convenience */ }
  }

  const interval = options.pollIntervalMs ?? 2000
  const deadline = deps.now() + (options.timeoutMs ?? 10 * 60 * 1000)
  const pollUrl = `${base}/api/cli/connect/${encodeURIComponent(code)}`

  while (true) {
    if (deps.signal?.aborted)
      return outcome('cancelled', 'cancelled')
    if (deps.now() >= deadline)
      return outcome('timeout', 'nobody approved it in time')

    await deps.sleep(Math.min(interval, Math.max(0, deadline - deps.now())), deps.signal)
    if (deps.signal?.aborted)
      return outcome('cancelled', 'cancelled')

    const polled = await request(deps, pollUrl, { headers: { Accept: 'application/json' } })
    // A dropped request while waiting is not the end: the code is still good.
    if (!polled)
      continue

    if (polled.status === 429) {
      await deps.sleep(retryAfterMs(polled, interval), deps.signal)
      continue
    }

    if (polled.status === 404)
      return outcome('expired', 'the request expired, run the command again')
    if (!polled.ok)
      return outcome('failed', `the service answered ${polled.status}`)

    const answer = await polled.json().catch(() => null)
    if (!isRecord(answer) || answer.status === 'pending')
      continue
    if (answer.status === 'expired')
      return outcome('expired', 'the request expired, run the command again')

    const grant = toGrant(answer, base, Boolean(HQ_SERVICES[service].env.license))
    if (!grant)
      return outcome('failed', 'the service approved the request without sending keys')

    return {
      grant,
      outcome: { service, status: 'connected', project: grant.project.name, dashboardUrl: grant.dashboardUrl || undefined, send: 'skipped', read: 'skipped' },
    }
  }
}

function envEntries(service: HqServiceName, grant: Grant): Record<string, string> {
  const names = HQ_SERVICES[service].env
  const entries: Record<string, string> = {}
  if (names.license && grant.licenseKey)
    return { [names.license]: grant.licenseKey }

  if (names.key)
    entries[names.key] = grant.ingestKey
  if (names.readKey)
    entries[names.readKey] = grant.readKey
  if (names.project)
    entries[names.project] = grant.project.id
  return entries
}

/** Send one test record with the ingest key and find it again with the read key. */
async function verify(service: HqServiceName, url: string, grant: Grant, options: HqConnectOptions, deps: HqCliDeps): Promise<{ send: HqCheck, read: HqCheck, detail?: string }> {
  const kind = HQ_SERVICES[service].verify
  if (!kind)
    return { send: 'skipped', read: 'skipped' }

  const base = origin(url)

  if (kind === 'support') {
    const client = createHqClient({ services: { supporthq: { url: base, readKey: grant.readKey, project: grant.project.id } }, fetch: deps.fetch })
    const result = await client.support.conversations({ limit: 1 })
    return result.ok
      ? { send: 'skipped', read: 'pass' }
      : { send: 'skipped', read: 'fail', detail: describeUnavailable(result) }
  }

  const marker = `hq-connect-${crypto.randomUUID().slice(0, 8)}`
  const message = `buddy hq:connect test ${marker}`
  const timestamp = new Date(deps.now()).toISOString()

  const sent = kind === 'log'
    ? await request(deps, `${base}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-LogHQ-Key': grant.ingestKey },
        body: JSON.stringify({ logs: [{ level: 'info', message, timestamp, context: { source: 'buddy hq:connect' } }] }),
      })
    : await request(deps, `${base}/errors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: grant.ingestKey, type: 'HqConnectTest', message, level: 'info', environment: 'hq-connect', timestamp, sdk: { name: 'buddy.hq-connect' } }),
      })
  if (!sent?.ok)
    return { send: 'fail', read: 'skipped', detail: sent ? `sending the test ${kind} answered ${sent.status}` : `sending the test ${kind} did not get through` }

  // Past its allowance a service still answers 2xx and keeps one record in
  // ten. BugHQ says `sampled`, LogHQ says it stored none. The keys work; there
  // is just nothing to read back.
  const receipt = await sent.json().catch(() => null)
  if (isRecord(receipt) && (receipt.sampled === true || receipt.stored === 0))
    return { send: 'pass', read: 'skipped', detail: `the plan allowance is used up, so the test ${kind} was not kept` }

  const client = createHqClient({
    services: { [service]: { url: base, readKey: grant.readKey, project: grant.project.id } },
    timeoutMs: REQUEST_TIMEOUT_MS,
    fetch: (input, init) => deps.fetch(input, init),
  })

  let reason = `the test ${kind} was accepted but did not show up`
  const attempts = options.readAttempts ?? 5

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0)
      await deps.sleep(1000, deps.signal)
    if (deps.signal?.aborted)
      return { send: 'pass', read: 'fail', detail: 'cancelled' }

    if (kind === 'log') {
      const page = await client.logs.list({ search: marker, limit: 5 })
      if (page.ok && page.data.logs.some(log => log.message.includes(marker)))
        return { send: 'pass', read: 'pass' }

      if (!page.ok)
        reason = describeUnavailable(page)
    }
    else {
      const list = await client.issues.list()
      if (list.ok && list.data.some(issue => issue.title.includes(marker)))
        return { send: 'pass', read: 'pass' }

      if (!list.ok)
        reason = describeUnavailable(list)
    }
  }

  return { send: 'pass', read: 'fail', detail: reason }
}

/** Why a read came back empty, for the person at the terminal. */
export function describeUnavailable(result: HqUnavailable): string {
  switch (result.reason) {
    case 'not_configured': return 'not connected'
    case 'unauthorized': return 'the read key was refused'
    case 'timeout': return 'the service did not answer in time'
    case 'network': return 'the service could not be reached'
    case 'http': return result.status === 404 ? 'not available yet' : `the service answered ${result.status}`
    case 'bad_response': return 'the service answered something unexpected'
  }
}

export function renderTable(headers: string[], rows: string[][]): string[] {
  const widths = headers.map((header, column) => Math.max(header.length, ...rows.map(row => (row[column] ?? '').length)))
  const line = (cells: string[]): string => cells.map((cell, column) => (cell ?? '').padEnd(widths[column]!)).join('  ').trimEnd()
  return [line(headers), line(widths.map(width => '-'.repeat(width))), ...rows.map(line)]
}

/**
 * The env file a deploy to `environment` reads: `.env.production`.
 *
 * The name becomes part of a path, so it is held to what an environment is
 * called. Anything else (a slash, a dot, a space) is refused before a file is
 * touched. Which file a name means is `buddy env:set --env`'s rule, not a
 * second one: `development`, `dev` and `local` are `.env` itself.
 */
export function hqEnvFile(environment: string): string {
  if (!/^[a-z][a-z0-9_-]*$/i.test(environment))
    throw new Error(`"${environment}" is not an environment name. Use one like production or staging.`)

  return resolveEnvFile(undefined, environment) || '.env'
}

const CONNECT_WORDS: Record<HqConnectStatus, string> = {
  connected: 'pass',
  unavailable: 'not available yet',
  unreachable: 'fail',
  expired: 'fail',
  timeout: 'fail',
  cancelled: 'cancelled',
  failed: 'fail',
}

const CHECK_WORDS: Record<HqCheck, string> = { pass: 'pass', fail: 'fail', skipped: '-' }

export function connectTable(outcomes: HqConnectOutcome[]): string[] {
  return renderTable(
    ['Service', 'Connect', 'Send', 'Read back', 'Note'],
    outcomes.map(outcome => [
      HQ_SERVICES[outcome.service].label,
      CONNECT_WORDS[outcome.status],
      CHECK_WORDS[outcome.send],
      CHECK_WORDS[outcome.read],
      outcome.status === 'unavailable' ? '' : outcome.detail ?? '',
    ]),
  )
}

/**
 * Connect each service in turn. A service that fails, or has not shipped the
 * contract, never stops the ones after it; only a cancel does.
 */
export async function runHqConnect(services: HqServiceName[], config: HqServicesConfig, options: HqConnectOptions, deps: HqCliDeps): Promise<HqConnectResult> {
  const outcomes: HqConnectOutcome[] = []

  for (const service of services) {
    const { label } = HQ_SERVICES[service]

    if (deps.signal?.aborted) {
      outcomes.push({ service, status: 'cancelled', detail: 'cancelled', send: 'skipped', read: 'skipped' })
      continue
    }

    const url = config[service]?.url

    if (!url) {
      outcomes.push({ service, status: 'failed', detail: 'no URL is configured in config/services.ts', send: 'skipped', read: 'skipped' })
      continue
    }

    const bundle = options.bundle && !outcomes.some(entry => entry.status === 'connected')
    const { outcome, grant } = await connectOne(service, url, { ...options, bundle }, deps)

    if (!grant) {
      if (outcome.status === 'unavailable')
        deps.print(`${label}: not available yet`)
      else if (outcome.status !== 'cancelled')
        deps.print(`${label}: not connected (${outcome.detail})`)
      outcomes.push(outcome)
      continue
    }

    const entries = envEntries(service, grant)
    // `--env development` names `.env`, which is written either way.
    const named = options.environment ? hqEnvFile(options.environment) : '.env'
    const deployFile = named === '.env' ? undefined : named

    try {
      await deps.writeEnv(entries)
    }
    catch (error) {
      // The message is the file system's, never the value's.
      const why = error instanceof Error ? error.message : 'unknown error'
      deps.print(`${label}: approved, but the keys could not be written to .env (${why})`)
      outcomes.push({ ...outcome, status: 'failed', detail: 'the keys could not be written to .env' })
      continue
    }

    if (deployFile) {
      try {
        await deps.writeEnv(entries, options.environment)
      }
      catch (error) {
        const why = error instanceof Error ? error.message : 'unknown error'
        deps.print(`${label}: approved and the keys are in .env, but they could not be written to ${deployFile} (${why})`)
        outcomes.push({ ...outcome, status: 'failed', detail: `the keys could not be written to ${deployFile}` })
        continue
      }
    }

    const written = deployFile ? `.env and ${deployFile}` : '.env'
    deps.print(grant.licenseKey
      ? `${label}: licensed "${grant.project.name}". Licence written to ${written}.`
      : `${label}: connected to project "${grant.project.name}". Keys written to ${written}.`)
    if (grant.dashboardUrl)
      deps.print(`  Dashboard: ${grant.dashboardUrl}`)
    await deps.afterConnect?.(service, url, { ingestKey: grant.ingestKey, readKey: grant.readKey, project: grant.project })?.catch(() => {})

    // StatusHQ has nothing to watch until it is told the app's routes, so a
    // connect sends them straight away. A sync that fails is said and is not
    // the connect failing: the keys are written, and `buddy hq:sync` retries.
    if (service === 'statushq' && options.routes && grant.ingestKey) {
      try {
        const input = await options.routes()
        const synced = await syncRoutes({ url, key: grant.ingestKey }, { name: options.app, baseUrl: input.baseUrl }, input.manifest, deps)
        for (const line of describeRouteSync(input.manifest, synced))
          deps.print(line.replace(/^StatusHQ: /, '  '))
      }
      catch (error) {
        deps.print(`  Routes not synced (${error instanceof Error ? error.message : 'the routes could not be read'}). Run \`buddy hq:sync\` to try again.`)
      }
    }

    if (options.verify === false) {
      outcomes.push(outcome)
      continue
    }

    outcomes.push({ ...outcome, ...await verify(service, url, grant, options, deps) })
  }

  if (deps.signal?.aborted)
    deps.print('Cancelled. Services already connected keep their keys.')

  deps.print('')
  for (const line of connectTable(outcomes))
    deps.print(line)

  // Said once, after everything else, so it is the last thing read: a connect
  // that ends in a row of passes is otherwise taken for a finished job.
  if (!options.environment && outcomes.some(outcome => outcome.status === 'connected') && deps.envFileExists?.(hqEnvFile('production'))) {
    deps.print('')
    deps.print(`The keys are in .env only, and a deploy reads ${hqEnvFile('production')}. Run this again with --env production to write them there too.`)
  }

  const ok = outcomes.every(outcome =>
    outcome.status === 'unavailable'
    || (outcome.status === 'connected' && outcome.send !== 'fail' && outcome.read !== 'fail'))
  return { outcomes, ok }
}

export interface HqStatusRow {
  service: HqServiceName
  meter?: string
  used?: number
  limit?: number | null
  period?: string
  state?: string
  /** Set once usage is at 80 percent of the allowance or more. */
  upgradeUrl?: string
  /** Why there is no usage to show. */
  unavailable?: string
}

const count = (value: number): string => value.toLocaleString('en-US')

/** ReportsHQ's own key shape: `rhq_lic_` and 32 hex characters. The same check its package makes. */
const REPORTSHQ_LICENSE = /^rhq_lic_[0-9a-f]{32}$/

/**
 * Where a ReportsHQ licence stands, without a network call and without
 * showing the key. Shape only: whether a licence is current is a question
 * ReportsHQ deliberately never asks a server.
 */
export function describeReportsHqLicense(license: string | undefined): string {
  if (!license)
    return 'unlicensed. Reports work in full; set REPORTSHQ_LICENSE to remove the notice'

  return REPORTSHQ_LICENSE.test(license)
    ? 'licensed (checked offline, nothing is metered)'
    : 'the licence key is not in the expected format. Reports are unaffected'
}

/** Usage against each connected service's allowance. A service with no read key is not connected and is left out. */
export async function runHqStatus(config: HqServicesConfig, deps: Pick<HqCliDeps, 'fetch' | 'print'>, services: HqServiceName[] = HQ_SERVICE_NAMES): Promise<HqStatusRow[]> {
  const connected = services.filter(service => config[service]?.url && config[service]?.readKey)
  const license = services.includes('reportshq') ? config.reportshq?.license : undefined

  if (!connected.length && !license) {
    deps.print('No HQ service is connected yet. Run `buddy hq:connect` to connect one.')
    return []
  }

  const client = createHqClient({
    services: Object.fromEntries(connected.map(service => [service, { url: config[service]!.url, readKey: config[service]!.readKey! }])),
    timeoutMs: REQUEST_TIMEOUT_MS,
    fetch: (input, init) => deps.fetch(input, init),
  })

  const rows: HqStatusRow[] = []

  for (const [index, usage] of (await Promise.all(connected.map(service => client.getUsage(service)))).entries()) {
    const service = connected[index]!

    if (!usage.ok) {
      rows.push({ service, unavailable: describeUnavailable(usage) })
      continue
    }

    if (!usage.data.length)
      rows.push({ service, unavailable: 'no meters reported' })

    for (const report of usage.data) {
      const over = report.limit !== null && report.limit > 0 && report.used / report.limit >= 0.8
      rows.push({
        service,
        meter: report.meter,
        used: report.used,
        limit: report.limit,
        period: report.period,
        state: report.state,
        ...(over ? { upgradeUrl: report.upgradeUrl } : {}),
      })
    }
  }

  if (license)
    rows.push({ service: 'reportshq', unavailable: describeReportsHqLicense(license) })

  const table = renderTable(
    ['Service', 'Meter', 'Used', 'Limit', 'Period', 'State'],
    rows.map(row => row.unavailable
      ? [HQ_SERVICES[row.service].label, row.unavailable]
      : [
          HQ_SERVICES[row.service].label,
          row.meter!,
          count(row.used!),
          row.limit === null ? 'unlimited' : count(row.limit!),
          row.period!,
          row.state!,
        ]),
  )
  for (const line of table)
    deps.print(line)

  const upgrades = rows.filter(row => row.upgradeUrl)
  if (upgrades.length)
    deps.print('')

  for (const row of upgrades) {
    const percent = Math.round((row.used! / row.limit!) * 100)
    deps.print(`${HQ_SERVICES[row.service].label} ${row.meter} is at ${percent}% of its allowance. Upgrade: ${row.upgradeUrl}`)
  }

  return rows
}

export interface SupportDoctorResult {
  ok: boolean
  checks: { name: 'configuration' | 'usage' | 'conversations' | 'installation' | 'widget', ok: boolean, detail: string }[]
}

/** Read-only checks. A doctor never sends a test customer conversation. */
export async function runSupportDoctor(config: HqServicesConfig, deps: Pick<HqCliDeps, 'fetch' | 'print'>, options: { origin?: string } = {}): Promise<SupportDoctorResult> {
  const service = config.supporthq
  const configured = Boolean(service?.url && service.key && service.readKey && service.project)
  const checks: SupportDoctorResult['checks'] = [{
    name: 'configuration',
    ok: configured,
    detail: configured ? 'server key, read key and project configured' : 'missing configuration; run `buddy support:install`',
  }]

  if (configured) {
    const client = createHqClient({ services: { supporthq: { url: service!.url, readKey: service!.readKey!, project: service!.project } }, fetch: deps.fetch })
    const usage = await client.getUsage('supporthq')
    checks.push({ name: 'usage', ok: usage.ok, detail: usage.ok ? `${usage.data.length} usage meters readable` : describeUnavailable(usage) })
    const conversations = await client.support.conversations({ limit: 1 })
    checks.push({ name: 'conversations', ok: conversations.ok, detail: conversations.ok ? 'project summaries readable' : describeUnavailable(conversations) })

    if (service?.enabled === true) {
      try {
        const target = new URL(service.url)
        if (target.username || target.password || target.search || target.hash || target.pathname !== '/' || (target.protocol !== 'https:' && !(target.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)))) throw new Error('Invalid support origin')

        const base = target.origin
        const probe = await deps.fetch(`${base}/api/v1/projects/${encodeURIComponent(service.project!)}/installation`, { headers: { Authorization: `Bearer ${service.key}` }, redirect: 'error', signal: AbortSignal.timeout(10000) })
        const body: unknown = probe.ok ? await probe.json() : null
        const current = new URL(options.origin || '').origin
        const accepted = isRecord(body) && body.service === 'supporthq' && body.protocol === 1 && body.project === service.project && body.buddyConnected === true && Array.isArray(body.allowedOrigins) && body.allowedOrigins.includes(current)
        checks.push({ name: 'installation', ok: accepted, detail: accepted ? 'approved project and exact app origin; no customer probe was created' : 'native installation or app origin is not approved' })
      }
      catch { checks.push({ name: 'installation', ok: false, detail: 'native installation could not be read' }) }

      if (service.messenger?.enabled) {
        try {
          const loader = new URL(service.messenger.loaderUrl || `${(service.url || 'https://hq.support').replace(/\/$/, '')}/support.js`)
          if (loader.username || loader.password || loader.search || loader.hash || (loader.protocol !== 'https:' && !(loader.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(loader.hostname)))) throw new Error('Invalid loader')

          const response = await deps.fetch(new URL('/widgets/manifest.json', loader).href, { redirect: 'error', signal: AbortSignal.timeout(10000) })
          const manifest: unknown = response.ok ? await response.json() : null
          const published = isRecord(manifest) && manifest.schemaVersion === 1 && Array.isArray(manifest.files) && manifest.files.some((file: unknown) => isRecord(file) && typeof file.path === 'string' && file.path.endsWith('/bundle.js') && typeof file.sha256 === 'string' && /^[a-f0-9]{64}$/.test(file.sha256) && typeof file.gzipBytes === 'number' && file.gzipBytes > 0 && file.gzipBytes <= 100000)
          checks.push({ name: 'widget', ok: published, detail: published ? 'published manifest reports a versioned widget within the initial code budget' : 'published widget manifest or size budget is unavailable' })
        }
        catch { checks.push({ name: 'widget', ok: false, detail: 'published widget could not be checked' }) }
      }
    }
  }

  for (const check of checks)
    deps.print(`HQ.support ${check.name}: ${check.ok ? 'pass' : 'fail'} (${check.detail})`)
  return { ok: checks.every(check => check.ok), checks }
}

/**
 * Send the app's routes to StatusHQ with the key it is already connected by.
 * `buddy hq:sync` and the tail of `buddy deploy`. Answers whether it synced;
 * never throws.
 */
export async function runHqRouteSync(
  config: HqServicesConfig,
  app: { name: string },
  input: RouteSyncInput,
  deps: Pick<HqCliDeps, 'fetch' | 'print'>,
  key: string | undefined = config.statushq?.key,
): Promise<boolean> {
  const outcome = await syncRoutes({ url: config.statushq?.url ?? '', key: key ?? '' }, { name: app.name, baseUrl: input.baseUrl }, input.manifest, deps)
  for (const line of describeRouteSync(input.manifest, outcome))
    deps.print(line)
  return outcome.ok
}
