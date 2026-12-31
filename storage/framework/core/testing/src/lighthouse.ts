import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { findChrome } from './chrome'

const lighthouseVersion = '13.8.0'
export const lighthouseCategories = ['performance', 'accessibility', 'best-practices', 'seo'] as const
export type LighthouseCategory = typeof lighthouseCategories[number]
export type LighthouseDevice = 'mobile' | 'desktop'
export interface LighthouseFinding { id: string, title: string, value?: string }
export interface LighthousePerformanceLoss extends LighthouseFinding { pointsLost: number }
export interface LighthouseMainThread {
  /** A CPU calibration score collected by Lighthouse on the audit host. */
  benchmarkIndex?: number
  /** Longest main-thread task in the report's selected throttling mode. */
  longestTaskMs?: number
}
const lcpTraceLabels = {
  timeToFirstByte: 'first byte',
  resourceLoadDelay: 'resource discovery',
  resourceLoadDuration: 'resource download',
  elementRenderDelay: 'element render',
} as const
type LighthouseLcpPhase = keyof typeof lcpTraceLabels
export interface LighthouseResult {
  url: string
  finalUrl: string
  device: LighthouseDevice
  scores: Record<LighthouseCategory, number>
  minimum: number
  passed: boolean
  findings: LighthouseFinding[]
  metrics: Record<string, number>
  largestPerformanceLoss?: LighthousePerformanceLoss
  /** Observed trace timings, in milliseconds. */
  lcpTraceMs?: Partial<Record<LighthouseLcpPhase, number>>
  mainThread?: LighthouseMainThread
  json: string
  html: string
}
export interface LighthouseOptions {
  urls: string[]
  outputDir: string
  device?: LighthouseDevice | 'both'
  minimum?: number
  timeoutMs?: number
  /** Save Chrome traces and DevTools logs alongside the reports. These can include request details. */
  saveAssets?: boolean
  /** Port of an isolated, already authenticated Chrome instance. */
  chromePort?: number
  /**
   * Runs per profile when Lighthouse fails to record the page load (its trace,
   * screenshots or protocol, which it asks you to run again for). Default 3.
   * Other failures, such as an unreachable page or no Chrome, are not retried.
   */
  attempts?: number
  /**
   * Load every page once in the auditing Chrome, unrecorded, before the first
   * audit. Default true when Lighthouse runs here, false with a custom runner.
   *
   * The first Chrome a fresh machine starts reads its own code, ICU data and
   * fonts from disk as each path first runs. Measured on a CI runner, the
   * first page audited spent 150 ms in PrePaint and 114 ms evaluating a script
   * that took 3 ms and 5 ms on the next load of the same page, and Lighthouse
   * multiplies every task by its CPU slowdown, so a page well inside its
   * total-blocking-time budget failed only when it came first. A phone that
   * opens the page already has its browser in memory; the warm-up measures
   * the page as it does. Each audit still gets a fresh profile and cache.
   */
  warmUp?: boolean
  onResult?: (result: LighthouseResult) => void | Promise<void>
}
export type LighthouseRunner = (args: string[], timeoutMs: number) => Promise<{ code: number, stderr: string }>
export interface LighthouseCollectionFailure { url: string, device: LighthouseDevice, message: string, attempts: number }

/**
 * Lighthouse runtime errors that come from recording the load rather than from
 * the page; Lighthouse's own messages for these say to run it again.
 */
const transientLighthouseErrors = ['NO_NAVSTART', 'NO_TRACING_STARTED', 'TRACING_ALREADY_STARTED', 'NO_SPEEDLINE_FRAMES', 'SPEEDINDEX_OF_ZERO', 'NO_SCREENSHOTS', 'INVALID_SPEEDLINE', 'NO_RESOURCE_REQUEST', 'NO_DCL', 'NO_FCP', 'NO_LCP', 'PROTOCOL_TIMEOUT', 'PARSING_PROBLEM', 'READ_FAILED'] as const

export function isTransientLighthouseError(message: string): boolean {
  return transientLighthouseErrors.some(code => new RegExp(`\\b${code}\\b`).test(message))
}

export function basicAuditOrigin(base: string, targets: string[]): string {
  const url = new URL(pageUrl(base))
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !loopback) throw new TypeError('Basic auth audits require HTTPS or loopback')
  if (targets.some(target => new URL(target, base).origin !== url.origin))
    throw new TypeError('Basic auth audit URLs must all share --base origin')

  return url.origin
}

function pageUrl(value: string, base?: string): string {
  const url = new URL(value, base)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new TypeError('Audit URLs must use HTTP or HTTPS without embedded credentials')

  url.hash = ''
  return url.href
}

/** A sitemap supplies paths on the selected preview origin, not its production canonical host. */
export async function lighthouseTargets(options: { url?: string, sitemap?: string, base?: string }): Promise<string[]> {
  const base = options.base || 'http://localhost:3000'
  const values = String(options.url || '').split(',').map(value => value.trim()).filter(Boolean)

  if (options.sitemap) {
    const xml = await readFile(resolve(options.sitemap), 'utf8')
    const locations = [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)].map(match => match[1]!.replaceAll('&amp;', '&'))
    if (!locations.length) throw new Error('The sitemap contains no page URLs')

    for (const location of locations) {
      const url = new URL(pageUrl(location))
      values.push(new URL(url.pathname + url.search, base).href)
    }
  }

  if (!values.length) throw new Error('Pass --url or --sitemap to select pages to audit')

  return [...new Set(values.map(value => pageUrl(value, base)))]
}

export interface LighthouseReportInput {
  runtimeError?: { message?: string, code?: string }
  categories?: Partial<Record<LighthouseCategory, {
    score?: number | null
    auditRefs?: ReadonlyArray<{ id: string, weight: number }>
  }>>
  audits?: Record<string, {
    score?: number | null
    title?: string
    displayValue?: string
    details?: {
      items?: ReadonlyArray<{
        duration?: number
        items?: ReadonlyArray<{ subpart?: string, duration?: number }>
      }>
    }
  }>
  environment?: { benchmarkIndex?: number }
}

/** Missing or malformed categories must never produce a passing receipt. */
export function lighthouseScores(report: LighthouseReportInput): Record<LighthouseCategory, number> {
  if (report.runtimeError) throw new Error(`Lighthouse could not measure the page: ${[report.runtimeError.message, report.runtimeError.code && `(${report.runtimeError.code})`].filter(Boolean).join(' ')}`)

  return Object.fromEntries(lighthouseCategories.map((category) => {
    const value = report.categories?.[category]?.score
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1)
      throw new Error(`Lighthouse returned no valid ${category} score`)

    return [category, Math.round(value * 100)]
  })) as Record<LighthouseCategory, number>
}

/** Identify the measured metric with the largest penalty under Lighthouse's own weights. */
function largestPerformanceLoss(report: LighthouseReportInput): LighthousePerformanceLoss | undefined {
  const references = report.categories?.performance?.auditRefs
  if (!Array.isArray(references)) return undefined

  let totalWeight = 0
  let largest: LighthousePerformanceLoss | undefined

  for (const { id, weight } of references) {
    const audit = report.audits?.[id]
    const score = audit?.score
    if (!Number.isFinite(weight) || weight <= 0 || typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) continue

    totalWeight += weight
    const loss = weight * (1 - score)
    if (loss > (largest?.pointsLost ?? 0))
      largest = { id, title: audit?.title ?? id, value: audit?.displayValue, pointsLost: loss }
  }

  if (largest) largest.pointsLost = 100 * largest.pointsLost / totalWeight
  return largest
}

function lcpTraceMs(report: LighthouseReportInput): LighthouseResult['lcpTraceMs'] {
  const phases = report.audits?.['lcp-breakdown-insight']?.details?.items?.[0]?.items
  if (!Array.isArray(phases)) return undefined

  const timings: NonNullable<LighthouseResult['lcpTraceMs']> = {}

  for (const phase of phases) {
    const name = phase?.subpart
    const duration = phase?.duration

    if (typeof name === 'string' && Object.hasOwn(lcpTraceLabels, name)
      && typeof duration === 'number' && Number.isFinite(duration) && duration >= 0)
      timings[name as LighthouseLcpPhase] = duration
  }

  return Object.keys(timings).length ? timings : undefined
}

function mainThreadDiagnostics(report: LighthouseReportInput): LighthouseMainThread | undefined {
  const diagnostics: LighthouseMainThread = {}
  const benchmarkIndex = report.environment?.benchmarkIndex
  if (typeof benchmarkIndex === 'number' && Number.isFinite(benchmarkIndex) && benchmarkIndex > 0)
    diagnostics.benchmarkIndex = benchmarkIndex

  const tasks = report.audits?.['long-tasks']?.details?.items

  if (Array.isArray(tasks)) {
    for (const task of tasks) {
      const duration = task?.duration
      if (typeof duration === 'number' && Number.isFinite(duration) && duration > (diagnostics.longestTaskMs ?? 0))
        diagnostics.longestTaskMs = duration
    }
  }

  return Object.keys(diagnostics).length ? diagnostics : undefined
}

function killProcessTree(pid: number, signal: NodeJS.Signals = 'SIGKILL'): void {
  if (!Number.isInteger(pid) || pid <= 0) return

  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal)
      return
    }
    catch {
      // Process group may already be gone; fall through to direct PID kill.
    }
  }

  try {
    process.kill(pid, signal)
  }
  catch {
    // Already exited.
  }
}

async function run(args: string[], timeoutMs: number, cwd: string, chromePath?: string) {
  const child = Bun.spawn(args, {
    cwd,
    env: chromePath ? { ...process.env, CHROME_PATH: chromePath } : undefined,
    stdout: 'ignore',
    stderr: 'pipe',
    detached: process.platform !== 'win32',
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    killProcessTree(child.pid, 'SIGTERM')
    setTimeout(() => killProcessTree(child.pid, 'SIGKILL'), 1500).unref?.()
  }, timeoutMs)
  timer.unref?.()

  try {
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    return {
      code: timedOut && code === 0 ? 124 : code,
      stderr: timedOut ? `${stderr}\nLighthouse timed out after ${timeoutMs}ms`.trim() : stderr,
    }
  }
  finally {
    clearTimeout(timer)
    // Reap any orphaned headless Chrome child processes left in the process group.
    killProcessTree(child.pid, 'SIGKILL')
  }
}

/**
 * Open each of `urls` once in Chrome and wait for it to load, recording
 * nothing (see `LighthouseOptions.warmUp`). With `chromePort` it uses that
 * Chrome, in a tab of its own, so a signed-in session loads the pages it will
 * audit; otherwise it starts `chromePath`, the executable Lighthouse is given,
 * with `args`. A
 * page that fails to load here is left for its audit to report.
 */
async function warmChrome(urls: string[], options: { chromePath?: string, chromePort?: number, args: string[], timeoutMs: number }): Promise<void> {
  const { connect, launch, navigate } = await import('./browser')
  let cdp: Awaited<ReturnType<typeof connect>>
  let close: () => Promise<void>

  if (options.chromePort) {
    const origin = `http://127.0.0.1:${options.chromePort}`
    const target = await fetch(`${origin}/json/new?about:blank`, { method: 'PUT' }).then(response => response.json()) as { webSocketDebuggerUrl: string }
    cdp = await connect(target.webSocketDebuggerUrl)
    close = async () => {
      await cdp.send('Page.close').catch(() => {})
      cdp.disconnect()
    }
    await Promise.all([cdp.send('Page.enable'), cdp.send('Network.enable')])
  }
  else {
    const chrome = await launch({ chromePath: options.chromePath, shared: false, viewport: false, args: options.args })
    cdp = chrome.cdp
    close = chrome.close
  }

  try {
    for (const url of urls)
      await navigate(cdp, url, { quietMs: 250, timeoutMs: options.timeoutMs }).catch(() => false)
  }
  finally {
    await close()
  }
}

/** Run the standard Lighthouse mobile/desktop profiles sequentially to avoid CPU contention. */
export async function auditLighthouse(options: LighthouseOptions, runner?: LighthouseRunner): Promise<LighthouseResult[]> {
  const minimum = options.minimum ?? 100
  const device = options.device || 'both'
  if (!Number.isFinite(minimum) || minimum < 0 || minimum > 100) throw new TypeError('Minimum score must be between 0 and 100')
  if (!['mobile', 'desktop', 'both'].includes(device)) throw new TypeError('Choose mobile, desktop or both')
  if (!options.urls.length) throw new TypeError('Select at least one page to audit')

  const timeoutMs = options.timeoutMs ?? 120_000
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('Lighthouse timeout must be a positive number')

  const attempts = options.attempts ?? 3
  if (!Number.isInteger(attempts) || attempts < 1) throw new TypeError('Lighthouse attempts must be a positive whole number')

  const urls = [...new Set(options.urls.map(url => pageUrl(url)))]
  const directory = resolve(options.outputDir)
  await mkdir(directory, { recursive: true })
  const devices: LighthouseDevice[] = device === 'both' ? ['mobile', 'desktop'] : [device]
  const results: LighthouseResult[] = []
  const failures: LighthouseCollectionFailure[] = []
  const summary = (status: 'running' | 'complete' | 'failed', error?: string) => writeFile(join(directory, 'summary.json'), `${JSON.stringify({ checkedAt: new Date().toISOString(), lighthouse: lighthouseVersion, minimum, status, error, failures, results }, null, 2)}\n`)
  await summary('running')
  let toolDirectory: string | undefined

  try {
    let command = [process.execPath, 'x', '--bun', `lighthouse@${lighthouseVersion}`]
    let execute = runner
    let chromePath: string | undefined

    if (!execute) {
      // Install once so another BunX process cannot replace dependencies mid-sweep.
      const cwd = toolDirectory = await mkdtemp(join(tmpdir(), 'stacks-lighthouse-'))
      await writeFile(join(cwd, 'package.json'), JSON.stringify({ private: true, dependencies: { lighthouse: lighthouseVersion } }))
      const install = await run([process.execPath, 'install', '--ignore-scripts', '--no-progress', '--prefer-offline', '--backend=copyfile'], timeoutMs, cwd)
      if (install.code !== 0) throw new Error(`Could not install Lighthouse ${lighthouseVersion}: ${install.stderr.trim() || `exit ${install.code}`}`)

      command = [process.execPath, join(cwd, 'node_modules/lighthouse/cli/index.js')]
      // Discover the same executable as Buddy, including Chrome for Testing.
      // A caller connecting to a running browser already chose its executable.
      chromePath = options.chromePort ? undefined : findChrome() ?? undefined
      execute = (args, timeout) => run(args, timeout, cwd, chromePath)
    }

    const needsNoSandbox = process.platform === 'linux' && (Boolean(process.env.CI) || process.getuid?.() === 0)
    const chromeFlags = needsNoSandbox
      ? '--headless=new --no-sandbox --use-mock-keychain'
      : '--headless=new --use-mock-keychain'
    // Without a Chrome of its own to name, Lighthouse finds one itself, and
    // warming another would not warm it.
    if ((options.warmUp ?? !runner) && (chromePath || options.chromePort))
      await warmChrome(urls, { chromePath, chromePort: options.chromePort, args: needsNoSandbox ? ['--no-sandbox'] : [], timeoutMs })

    for (const url of urls) {
      for (const formFactor of devices) {
        const label = `${new URL(url).hostname}${new URL(url).pathname}`.replace(/[^a-z0-9-]+/gi, '-').slice(0, 100)
        const hash = createHash('sha256').update(url).digest('hex').slice(0, 12)
        const output = join(directory, `${label}-${hash}-${formFactor}`)
        const args = [...command, url, '--quiet',
          `--chrome-flags=${chromeFlags}`,
          `--only-categories=${lighthouseCategories.join(',')}`, '--output=json', '--output=html', `--output-path=${output}`,
          ...(options.saveAssets ? ['--save-assets'] : []),
          ...(formFactor === 'desktop' ? ['--preset=desktop'] : []),
          ...(options.chromePort ? [`--port=${options.chromePort}`] : []),
        ]
        const json = `${output}.report.json`
        let report
        let scores
        let failure: LighthouseCollectionFailure | undefined

        for (let attempt = 1; attempt <= attempts; attempt++) {
          try {
            await rm(json, { force: true })
            const outcome = await execute(args, timeoutMs)
            if (outcome.code !== 0) throw new Error(outcome.stderr.trim() || `exit ${outcome.code}`)

            report = JSON.parse(await readFile(json, 'utf8'))
            scores = lighthouseScores(report)
            failure = undefined
            break
          }
          catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            failure = { url, device: formFactor, message, attempts: attempt }
            if (!isTransientLighthouseError(message)) break
          }
        }

        if (failure || !report || !scores) {
          failures.push(failure!)
          await summary('running')
          continue
        }

        const metrics: Record<string, number> = {}

        for (const id of ['first-contentful-paint', 'largest-contentful-paint', 'speed-index', 'total-blocking-time', 'cumulative-layout-shift']) {
          const value = report.audits?.[id]?.numericValue
          if (typeof value === 'number' && Number.isFinite(value)) metrics[id] = value
        }

        const auditEntries = Object.entries(report.audits || {}) as Array<[string, { score?: number | null, title?: string, displayValue?: string }]>
        const result: LighthouseResult = {
          url, finalUrl: report.finalDisplayedUrl || report.finalUrl || url, device: formFactor, scores, minimum,
          passed: lighthouseCategories.every(category => scores[category] >= minimum),
          findings: auditEntries
            .filter(([, audit]) => audit.score !== null && typeof audit.score === 'number' && audit.score < 1)
            .map(([id, audit]) => ({ id, title: audit.title ?? id, value: audit.displayValue })),
          metrics,
          largestPerformanceLoss: largestPerformanceLoss(report),
          lcpTraceMs: lcpTraceMs(report),
          mainThread: mainThreadDiagnostics(report),
          json, html: `${output}.report.html`,
        }
        results.push(result)
        await summary('running')
        await options.onResult?.(result)
      }
    }

    if (failures.length) {
      const first = failures[0]!
      throw new Error(`Lighthouse failed to collect ${failures.length} profile(s). First failure on ${first.url} (${first.device}): ${first.message}`)
    }

    await summary('complete')
  }
  catch (error) {
    await summary('failed', error instanceof Error ? error.message : String(error))
    throw error
  }
  finally {
    if (toolDirectory) await rm(toolDirectory, { recursive: true, force: true })
  }

  return results
}

export function formatLighthouseResult(result: LighthouseResult): string {
  const scores = lighthouseCategories.map(category => `${category} ${result.scores[category]}`).join(', ')
  const loss = result.scores.performance < result.minimum ? result.largestPerformanceLoss : undefined
  const detail = loss ? ` | ${loss.title}${loss.value ? ` ${loss.value}` : ''} cost ${loss.pointsLost.toFixed(2)} performance points` : ''
  const slowestPhase = loss?.id === 'largest-contentful-paint' && result.lcpTraceMs
    ? Object.entries(result.lcpTraceMs).sort((a, b) => b[1] - a[1])[0]
    : undefined
  const trace = slowestPhase ? ` | LCP trace ${lcpTraceLabels[slowestPhase[0] as LighthouseLcpPhase]} ${Math.round(slowestPhase[1])} ms` : ''
  const mainThread = loss?.id === 'total-blocking-time' ? result.mainThread : undefined
  const task = mainThread?.longestTaskMs ? ` | Longest main-thread task ${Math.round(mainThread.longestTaskMs)} ms` : ''
  const benchmark = mainThread?.benchmarkIndex ? ` | Host CPU benchmark ${Math.round(mainThread.benchmarkIndex)}` : ''
  return `${result.passed ? 'PASS' : 'FAIL'} ${result.device} ${result.url}: ${scores}${detail}${trace}${task}${benchmark}`
}
