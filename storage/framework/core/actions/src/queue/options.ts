import { parseArgv } from '@stacksjs/cli'

/** Match Buddy's argv without coercing queue names, identities or filters. */
export function queueActionOptions(argv: string[] = process.argv.slice(2)): Record<string, string> {
  const { options } = parseArgv(argv, { coerceValues: false })
  if (options.q !== undefined && options.queue === undefined)
    options.queue = options.q
  delete options.q

  const values = new Set(['add', 'queue', 'id', 'for', 'concurrency', 'connection', 'interval', 'limit', 'maxJobs', 'maxTime', 'memory', 'name', 'key', 'olderThanDays', 'reason', 'since', 'status'])

  for (const [key, value] of Object.entries(options)) {
    if (values.has(key) && (typeof value !== 'string' || value.trim() === ''))
      throw new TypeError(`--${key} requires a value`)
  }

  return Object.fromEntries(Object.entries(options).map(([key, value]) => [key, String(value)]))
}
