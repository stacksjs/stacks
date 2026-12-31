import type { ErrorReport, ErrorReporter } from '@stacksjs/types'
import process from 'node:process'

/** A bounded, buffered reporter for the dashboard's native Error model table. */
export function createDatabaseErrorReporter(): ErrorReporter {
  let pending = 0
  let writing = Promise.resolve()
  let warned = false
  let legacySchema = false
  const warn = (message: string) => {
    if (warned) return

    warned = true
    process.stderr.write(`[error-reporting] Local error storage unavailable: ${message}\n`)
  }
  const isMissingResolutionOrStatusNull = (error: unknown): boolean => {
    const msg = error instanceof Error ? error.message : String(error)
    return /no column named resolution|unknown column 'resolution'|column "resolution" of relation "errors" does not exist|not null constraint failed:\s*errors\.status/i.test(msg)
  }
  return {
    name: 'database',
    report(event: ErrorReport) {
      if (pending >= 100) { warn('buffer full; further errors will be dropped until it drains.'); return }
      // Copy only operational metadata. Request bodies, headers and arbitrary
      // context may contain credentials and do not belong in the error store.
      const context: Record<string, unknown> = {}

      for (const key of ['requestId', 'method', 'status', 'label', 'userId']) {
        const value = event.context?.[key]
        if (typeof value === 'string' || typeof value === 'number') context[key] = value
      }

      const occurredAt = new Date()
      const status = typeof event.context?.status === 'number' ? event.context.status : null
      const row = {
        type: event.error.name || 'Error',
        message: event.error.message,
        stack: event.error.stack ?? '',
        status,
        resolution: 'unresolved' as const,
        additional_info: JSON.stringify(context),
      }
      pending++
      writing = writing.then(async () => {
        const { db, sqlDateTime } = await import('./runtime')
        const timestamp = sqlDateTime(occurredAt)
        const insertLegacy = () => db.insertInto('errors').values({
          type: row.type,
          message: row.message,
          stack: row.stack,
          status: row.status ?? 0,
          additional_info: row.additional_info,
          created_at: timestamp,
          updated_at: timestamp,
        }).execute()

        if (legacySchema) {
          await insertLegacy()
          return
        }

        try {
          await db.insertInto('errors').values({ ...row, created_at: timestamp, updated_at: timestamp }).execute()
        }
        catch (error) {
          if (isMissingResolutionOrStatusNull(error)) {
            legacySchema = true
            await insertLegacy()
            return
          }

          throw error
        }
      }).catch((error) => {
        // Never log through report()/log.error here: a failed reporter must
        // not recursively report itself or replace the original exception.
        warn(error instanceof Error ? error.message : String(error))
      }).finally(() => { pending-- })
    },
    async flush() { await writing },
  }
}
