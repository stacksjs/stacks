import { AsyncLocalStorage } from 'node:async_hooks'

type Level = 'warn' | 'error'

interface Expectation {
  level: Level
  message: string
  received: number
  active: boolean
}

// Allocate only for a test that requests capture. A global logger spy would
// steal output from concurrent requests and other tests.
let scopes: AsyncLocalStorage<Expectation[]> | undefined

/** @internal Called before writing a warning or a nonfatal error. */
export function consumeExpectedLog(level: Level, message: unknown): boolean {
  const match = scopes?.getStore()?.find(entry => entry.active && entry.level === level && entry.message === message)
  if (!match)
    return false

  match.received++
  return true
}

/**
 * Assert an exact number of calls to log.warn (including log.warning) or
 * log.error with this first argument. Only matching calls inside the operation
 * are captured. All other messages reach their usual destinations.
 */
export async function expectLog<T>(level: Level, message: string, run: () => T, times = 1): Promise<Awaited<T>> {
  if (!Number.isSafeInteger(times) || times < 1)
    throw new RangeError('Expected a positive number of log calls')

  scopes ??= new AsyncLocalStorage<Expectation[]>()
  const entry = { level, message, received: 0, active: true }

  try {
    const result = await scopes.run([entry, ...(scopes.getStore() ?? [])], run)
    if (entry.received !== times)
      throw new Error(`Expected ${times} log.${level} call(s) for "${message}", received ${entry.received}`)

    return result
  }
  finally {
    // Detached work inherits the store and may log after the test has ended.
    entry.active = false
  }
}
