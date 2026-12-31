import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { bold, cyan, dim, green, log, onUnknownSubcommand, red, yellow } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'

export type BenchmarkFetch = (input: string, init?: RequestInit) => Promise<Response>

export interface HttpBenchmarkOptions {
  readonly url: string
  readonly requests?: number
  readonly concurrency?: number
  readonly method?: string
  readonly headers?: Record<string, string> | readonly string[]
  readonly timeoutMs?: number
  readonly fetch?: BenchmarkFetch
}

export interface HttpBenchmarkLatency {
  readonly minMs: number
  readonly avgMs: number
  readonly p50Ms: number
  readonly p95Ms: number
  readonly p99Ms: number
  readonly maxMs: number
}

export interface HttpBenchmarkResult {
  readonly url: string
  readonly method: string
  readonly requests: number
  readonly concurrency: number
  readonly completed: number
  readonly succeeded: number
  readonly errors: number
  readonly statusCodes: Record<string, number>
  readonly totalDurationMs: number
  readonly rps: number
  readonly totalBytes: number
  readonly bytesPerSec: number
  readonly latency: HttpBenchmarkLatency
  readonly errorSamples: readonly string[]
}

/**
 * Parse one or more `"Name: Value"` header strings (or an existing header map)
 * into a normalized header dictionary.
 */
export function parseHeaderList(input?: Record<string, string> | string | readonly string[]): Record<string, string> {
  if (!input)
    return {}

  if (!Array.isArray(input) && typeof input !== 'string')
    return { ...(input as Record<string, string>) }

  const list = Array.isArray(input) ? input : [input]
  const headers: Record<string, string> = {}

  for (const raw of list) {
    if (typeof raw !== 'string')
      continue

    const idx = raw.indexOf(':')
    if (idx <= 0)
      continue

    const name = raw.slice(0, idx).trim()
    const value = raw.slice(idx + 1).trim()
    if (name)
      headers[name] = value
  }

  return headers
}

/**
 * Nearest-rank percentile on a pre-sorted ascending array of numbers.
 */
export function computePercentile(sorted: readonly number[], percentile: number): number {
  if (sorted.length === 0)
    return 0
  if (percentile <= 0)
    return sorted[0]!
  if (percentile >= 100)
    return sorted[sorted.length - 1]!

  const rank = Math.ceil((percentile / 100) * sorted.length)
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1))
  return sorted[index]!
}

function roundMetric(value: number): number {
  return Math.round(value * 100) / 100
}

/**
 * Run a concurrent HTTP load & latency benchmark against `url`.
 * Supports an injectable `fetch` function for deterministic unit testing.
 */
export async function runHttpBenchmark(options: HttpBenchmarkOptions): Promise<HttpBenchmarkResult> {
  const rawUrl = String(options.url ?? '').trim()
  if (!rawUrl)
    throw new Error('A target URL is required.')

  let parsedUrl: URL

  try {
    parsedUrl = new URL(rawUrl)
  }
  catch {
    throw new Error(`Invalid URL "${rawUrl}". Include the protocol, e.g. http://localhost:3000/up`)
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')
    throw new Error(`Unsupported protocol "${parsedUrl.protocol}". Only http: and https: are supported.`)

  const totalRequests = Math.max(1, Math.floor(Number(options.requests ?? 100) || 100))
  const concurrency = Math.max(1, Math.min(totalRequests, Math.floor(Number(options.concurrency ?? 10) || 10)))
  const method = String(options.method ?? 'GET').trim().toUpperCase() || 'GET'
  const timeoutMs = Math.max(1, Math.floor(Number(options.timeoutMs ?? 10_000) || 10_000))
  const headers = parseHeaderList(options.headers)
  const fetchFn: BenchmarkFetch = options.fetch ?? ((input, init) => fetch(input, init))

  const latencies: number[] = []
  const statusCodes: Record<string, number> = {}
  const errorSamples: string[] = []
  let nextIndex = 0
  let completed = 0
  let succeeded = 0
  let errors = 0
  let totalBytes = 0

  const startedAt = performance.now()

  const worker = async (): Promise<void> => {
    while (true) {
      const current = nextIndex++
      if (current >= totalRequests)
        return

      const reqStart = performance.now()

      try {
        const res = await fetchFn(parsedUrl.toString(), {
          method,
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        })

        const bodyBuffer = await res.arrayBuffer()
        const elapsed = performance.now() - reqStart
        latencies.push(elapsed)
        totalBytes += bodyBuffer.byteLength
        completed++

        const statusKey = String(res.status)
        statusCodes[statusKey] = (statusCodes[statusKey] ?? 0) + 1
        if (res.status >= 200 && res.status < 400)
          succeeded++
        else
          errors++
      }
      catch (err) {
        const elapsed = performance.now() - reqStart
        latencies.push(elapsed)
        completed++
        errors++
        if (errorSamples.length < 5)
          errorSamples.push(err instanceof Error ? err.message : String(err))
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()))

  const totalDurationMs = Math.max(0.01, performance.now() - startedAt)
  const durationSeconds = totalDurationMs / 1000
  const sorted = [...latencies].sort((a, b) => a - b)
  const sumLatency = sorted.reduce((acc, value) => acc + value, 0)

  const latency: HttpBenchmarkLatency = {
    minMs: sorted.length > 0 ? roundMetric(sorted[0]!) : 0,
    avgMs: sorted.length > 0 ? roundMetric(sumLatency / sorted.length) : 0,
    p50Ms: roundMetric(computePercentile(sorted, 50)),
    p95Ms: roundMetric(computePercentile(sorted, 95)),
    p99Ms: roundMetric(computePercentile(sorted, 99)),
    maxMs: sorted.length > 0 ? roundMetric(sorted[sorted.length - 1]!) : 0,
  }

  return {
    url: parsedUrl.toString(),
    method,
    requests: totalRequests,
    concurrency,
    completed,
    succeeded,
    errors,
    statusCodes,
    totalDurationMs: roundMetric(totalDurationMs),
    rps: roundMetric(completed / durationSeconds),
    totalBytes,
    bytesPerSec: roundMetric(totalBytes / durationSeconds),
    latency,
    errorSamples,
  }
}

/**
 * Format benchmark results for human-readable terminal display.
 */
export function formatBenchmarkSummary(result: HttpBenchmarkResult): string {
  const statusLine = Object.entries(result.statusCodes)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, count]) => `${code}:${count}`)
    .join('  ') || 'none'

  const kbPerSec = (result.bytesPerSec / 1024).toFixed(2)
  const errorColor = result.errors > 0 ? red : green

  const lines = [
    `${bold('HTTP Benchmark')} ${cyan(`${result.method} ${result.url}`)}`,
    dim('─'.repeat(60)),
    `Requests:     ${bold(String(result.completed))}/${result.requests}  (concurrency: ${result.concurrency})`,
    `Duration:     ${bold(`${result.totalDurationMs.toFixed(2)} ms`)}`,
    `Throughput:   ${green(`${result.rps.toFixed(2)} req/s`)}  (${kbPerSec} KB/s, ${result.totalBytes} bytes)`,
    `Statuses:     ${statusLine}`,
    `Errors:       ${errorColor(String(result.errors))}`,
    `Latency (ms): min=${result.latency.minMs}  avg=${result.latency.avgMs}  p50=${result.latency.p50Ms}  p95=${yellow(String(result.latency.p95Ms))}  p99=${yellow(String(result.latency.p99Ms))}  max=${result.latency.maxMs}`,
  ]

  if (result.errorSamples.length > 0) {
    lines.push('')
    lines.push(red('Sample errors:'))
    for (const sample of result.errorSamples)
      lines.push(`  • ${sample}`)
  }

  return lines.join('\n')
}

export function bench(buddy: CLI): void {
  buddy
    .command('bench <url>', 'Run a concurrent HTTP load and latency benchmark against a URL')
    .option('--requests <n>', 'Total number of requests to execute', { default: 100 })
    .option('--concurrency <n>', 'Number of concurrent workers', { default: 10 })
    .option('--method <method>', 'HTTP method (GET, POST, HEAD, etc.)', { default: 'GET' })
    .option('--header <header>', 'Request header in "Name: Value" format (repeatable)')
    .option('--timeout <ms>', 'Per-request timeout in milliseconds', { default: 10_000 })
    .option('--json', 'Output benchmark results as JSON', { default: false })
    .example('buddy bench http://localhost:3000/up')
    .example('buddy bench http://localhost:3000/api/health --requests 200 --concurrency 20')
    .example('buddy bench http://localhost:3000/api/users --header "Authorization: Bearer tok" --json')
    .action(async (
      url: string,
      options: {
        requests?: number | string
        concurrency?: number | string
        method?: string
        header?: string | string[]
        timeout?: number | string
        json?: boolean
      },
    ) => {
      try {
        const result = await runHttpBenchmark({
          url,
          requests: Number(options.requests ?? 100),
          concurrency: Number(options.concurrency ?? 10),
          method: options.method || 'GET',
          headers: parseHeaderList(options.header),
          timeoutMs: Number(options.timeout ?? 10_000),
        })

        if (options.json)
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
        else
          console.log(formatBenchmarkSummary(result))

        process.exit(result.succeeded > 0 || result.errors === 0 ? ExitCode.Success : ExitCode.FatalError)
      }
      catch (err) {
        await log.error('Benchmark failed:', err)
        process.exit(ExitCode.FatalError)
      }
    })

  onUnknownSubcommand(buddy, 'bench')
}
