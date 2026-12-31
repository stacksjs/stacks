/** Durable queues serialize Date arguments to ISO strings. Never substitute wall time for an invalid cutoff. */
export function jobDate(value: Date | number | string | undefined): Date | undefined {
  if (value === undefined)
    return undefined
  if (!(value instanceof Date) && typeof value !== 'string' && !Number.isSafeInteger(value))
    throw new RangeError('Invalid job timestamp')

  const date = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(date.getTime()) || (typeof value === 'string' && value !== date.toISOString()))
    throw new RangeError('Invalid job timestamp')

  return date
}

/** Skip unmigrated features, but let failures in other tables or services reach the queue. */
export function missingJobTable(error: unknown, ...tables: string[]): boolean {
  const e = error as { message?: string, code?: string, errno?: number | string } | null
  const message = String(e?.message ?? error ?? '').toLowerCase()
  const named = /no such table:\s*([\w.]+)/.exec(message)
    ?? /(?:relation|table) ['"]([\w.]+)['"] (?:does not|doesn't) exist/.exec(message)

  if (named?.[1]) {
    const name = named[1].split('.').at(-1)
    return tables.some(table => table.toLowerCase() === name)
  }

  // Some drivers expose only a SQLSTATE or a localized error.
  return e?.code === '42P01' || e?.errno === '42P01' || e?.code === 'ER_NO_SUCH_TABLE' || e?.errno === 1146
}

/**
 * Whether every table is migrated. Asked before a sweep that most apps have no
 * tables for: a query on a missing table is logged as an error, and on Postgres
 * aborts the transaction it is in.
 */
export async function jobTablesExist(...tables: string[]): Promise<boolean> {
  const { tableExists } = await import('@stacksjs/database/runtime')

  for (const table of tables) {
    if (!await tableExists(table))
      return false
  }

  return true
}

/**
 * One section of the app's config, once it has loaded. Read any earlier, or
 * after its file failed to load, the framework's default would stand in for
 * it, and a job that deletes would delete what the app asked to keep.
 */
export async function jobConfig<T>(section: string, unknown: string): Promise<T | undefined> {
  const { awaitConfig, configSource } = await import('@stacksjs/config')
  const config = await awaitConfig() as unknown as Record<string, unknown>
  const failure = configSource()?.failed.find(file => file.name === section)
  if (failure)
    throw new Error(`config/${section}.ts did not load, so ${unknown} is unknown: ${failure.error}`)

  return config[section] as T | undefined
}

/** A fire-and-forget dispatch would acknowledge delivery before listeners settle. */
export async function deliverJobEvent(topic: string, payload: unknown): Promise<void> {
  const { dispatchAndCollect } = await import('@stacksjs/events')
  const results = await dispatchAndCollect(topic as never, payload as never)
  if (results.length === 0)
    throw new Error(`No listener registered for topic '${topic}'`)

  for (const result of results) {
    if (!result.ok)
      throw result.error
  }
}
