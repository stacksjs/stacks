import type { Collector } from '../collectors'
import type { Collection } from '../context'
import type { ExceptionEntry } from '../types'
import { parseStack, sourceExcerpt } from '../frames'
import { redact, redactString } from '../redact'

const recorded = new WeakMap<Collection, WeakSet<object>>()

/** Record a thrown value against a request, once however many layers report it. */
export function recordException(collection: Collection, thrown: unknown, context?: unknown): void {
  const error = thrown instanceof Error ? thrown : new Error(typeof thrown === 'string' ? thrown : 'Non-error value thrown')
  let seen = recorded.get(collection)

  if (!seen) {
    seen = new WeakSet()
    recorded.set(collection, seen)
  }

  if (seen.has(error))
    return

  seen.add(error)
  collection.push<ExceptionEntry>('exceptions', {
    name: error.name || 'Error',
    message: redactString(String(error.message ?? '')).slice(0, 4000),
    at: collection.elapsed(),
    frames: parseStack(error.stack),
    context: context === undefined ? undefined : redact(context, { maxDepth: 4 }),
  }, 50)
}

export const exceptionsCollector: Collector = {
  name: 'exceptions',
  label: 'Exceptions',
  async install({ current }) {
    const { registerErrorReporter } = await import('@stacksjs/error-handling')
    return registerErrorReporter({
      name: 'debugbar',
      report({ error, context }) {
        const collection = current()
        if (collection)
          recordException(collection, error, context)
      },
    })
  },
  async collect(collection) {
    const exceptions = collection.list<ExceptionEntry>('exceptions')
    if (exceptions.length === 0)
      return undefined

    for (const exception of exceptions) {
      const frame = exception.frames.find(candidate => candidate.app && candidate.line)
      if (frame)
        exception.excerpt = await sourceExcerpt(frame.file, frame.line!)
    }

    return exceptions
  },
}
