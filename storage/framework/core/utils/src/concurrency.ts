import type { AsyncLocalStorage } from 'node:async_hooks'
import type { DeferredScope } from './defer'
import { defer, DEFER_STORAGE_KEY } from './defer'

export type ConcurrencyDriver = 'async' | 'sync' | 'worker'

export type ConcurrencyTask<T = unknown> = () => T | Promise<T>

export interface ConcurrencyRunOptions {
  /** Maximum number of tasks executing simultaneously (default: Infinity). */
  concurrency?: number
  /** Execution driver: `'async'` (default), `'sync'`, or `'worker'` (Bun Worker thread). */
  driver?: ConcurrencyDriver
}

export interface ConcurrencyMapOptions {
  /** Maximum number of concurrent mapper invocations (default: Infinity). */
  concurrency?: number
}

type TaskResultsArray<T extends readonly ConcurrencyTask<unknown>[]> = {
  [K in keyof T]: T[K] extends ConcurrencyTask<infer R> ? Awaited<R> : never
}

type TaskResultsRecord<T extends Record<string, ConcurrencyTask<unknown>>> = {
  [K in keyof T]: T[K] extends ConcurrencyTask<infer R> ? Awaited<R> : never
}

function normalizeConcurrency(concurrency?: number): number {
  if (concurrency === undefined) return Number.POSITIVE_INFINITY
  if (concurrency === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY

  if (!Number.isFinite(concurrency) || concurrency < 1) {
    throw new RangeError('Concurrency limit must be a positive integer or Infinity')
  }

  return Math.floor(concurrency)
}

async function runInWorker<T>(task: ConcurrencyTask<T>): Promise<T> {
  const fnSource = task.toString()
  const workerScript = `
self.onmessage = async () => {
  try {
    const fn = (${fnSource});
    const value = await fn();
    self.postMessage({ ok: true, value });
  } catch (err) {
    self.postMessage({
      ok: false,
      name: err && typeof err === 'object' && 'name' in err ? String(err.name) : 'Error',
      message: err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err),
      stack: err && typeof err === 'object' && 'stack' in err ? String(err.stack) : undefined,
    });
  }
};
`
  const blob = new Blob([workerScript], { type: 'application/javascript' })
  const url = URL.createObjectURL(blob)
  const worker = new Worker(url)

  return new Promise<T>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      worker.onmessage = null
      worker.onerror = null
      worker.onmessageerror = null
      try { worker.terminate() }
      catch { /* ignore termination errors */ }
      URL.revokeObjectURL(url)
    }
    const finishResolve = (value: T) => {
      if (settled) return

      settled = true
      cleanup()
      resolve(value)
    }
    const finishReject = (error: unknown) => {
      if (settled) return

      settled = true
      cleanup()
      reject(error)
    }

    worker.addEventListener('close', () => {
      finishReject(new Error('Worker exited without returning a result'))
    }, { once: true })

    worker.onmessage = (event: MessageEvent) => {
      const data = event.data as
        | { ok: true, value: T }
        | { ok: false, name: string, message: string, stack?: string }

      if (data && data.ok) {
        finishResolve(data.value)
      }
      else {
        const error = new Error(data?.message ?? 'Worker task failed')
        if (data?.name) error.name = data.name
        if (data?.stack) error.stack = data.stack
        finishReject(error)
      }
    }

    worker.onerror = (event: ErrorEvent) => {
      finishReject(event.error instanceof Error ? event.error : new Error(event.message || 'Worker execution error'))
    }

    worker.onmessageerror = () => {
      finishReject(new Error('Worker failed to deserialize message'))
    }

    try {
      worker.postMessage(null)
    }
    catch (err) {
      finishReject(err)
    }
  })
}

async function executeTaskList(
  tasks: readonly ConcurrencyTask<unknown>[],
  options: ConcurrencyRunOptions = {},
): Promise<unknown[]> {
  if (tasks.length === 0) return []

  const driver = options.driver ?? 'async'
  const limit = normalizeConcurrency(options.concurrency)

  if (driver === 'sync') {
    const results: unknown[] = new Array(tasks.length)

    for (let i = 0; i < tasks.length; i++) {
      results[i] = await tasks[i]!()
    }

    return results
  }

  const executor = driver === 'worker'
    ? (task: ConcurrencyTask<unknown>) => runInWorker(task)
    : (task: ConcurrencyTask<unknown>) => Promise.resolve().then(() => task())

  if (limit >= tasks.length) {
    return Promise.all(tasks.map(task => executor(task)))
  }

  // Bounded concurrency worker pool preserving result order
  const results: unknown[] = new Array(tasks.length)
  let nextIndex = 0
  let aborted = false

  async function workerLoop(): Promise<void> {
    while (!aborted && nextIndex < tasks.length) {
      const current = nextIndex++

      try {
        results[current] = await executor(tasks[current]!)
      }
      catch (err) {
        aborted = true
        throw err
      }
    }
  }

  const poolSize = Math.min(limit, tasks.length)
  const workers: Promise<void>[] = []

  for (let i = 0; i < poolSize; i++) {
    workers.push(workerLoop())
  }

  await Promise.all(workers)
  return results
}

function isInsideDeferScope(): boolean {
  const g = globalThis as unknown as Record<symbol, unknown>
  const storage = g[DEFER_STORAGE_KEY] as AsyncLocalStorage<DeferredScope> | undefined
  return Boolean(storage?.getStore())
}

/**
 * Run tasks concurrently (array or keyed record), map items with bounded
 * parallelism, or defer fire-and-forget tasks after the current tick/response.
 */
async function run<const T extends readonly ConcurrencyTask<unknown>[]>(
  tasks: T,
  options?: ConcurrencyRunOptions,
): Promise<TaskResultsArray<T>>
async function run<T extends Record<string, ConcurrencyTask<unknown>>>(
  tasks: T,
  options?: ConcurrencyRunOptions,
): Promise<TaskResultsRecord<T>>
async function run(
  tasks: readonly ConcurrencyTask<unknown>[] | Record<string, ConcurrencyTask<unknown>>,
  options: ConcurrencyRunOptions = {},
): Promise<unknown> {
  if (Array.isArray(tasks)) {
    return executeTaskList(tasks, options)
  }

  const entries = Object.entries(tasks)
  const results = await executeTaskList(
    entries.map(([, fn]) => fn),
    options,
  )
  const output: Record<string, unknown> = {}

  for (let i = 0; i < entries.length; i++) {
    Object.defineProperty(output, entries[i]![0], {
      value: results[i],
      writable: true,
      enumerable: true,
      configurable: true,
    })
  }

  return output
}

/**
 * Map an iterable of items concurrently with bounded parallelism while
 * preserving the original order of items.
 */
async function map<T, U>(
  items: Iterable<T>,
  fn: (item: T, index: number) => U | Promise<U>,
  options: ConcurrencyMapOptions = {},
): Promise<U[]> {
  const list = Array.from(items)
  if (list.length === 0) return []

  const limit = normalizeConcurrency(options.concurrency)
  if (limit >= list.length) {
    return Promise.all(list.map((item, index) => Promise.resolve().then(() => fn(item, index))))
  }

  const results: U[] = new Array(list.length)
  let nextIndex = 0
  let aborted = false

  async function workerLoop(): Promise<void> {
    while (!aborted && nextIndex < list.length) {
      const current = nextIndex++

      try {
        results[current] = await fn(list[current]!, current)
      }
      catch (err) {
        aborted = true
        throw err
      }
    }
  }

  const poolSize = Math.min(limit, list.length)
  const workers: Promise<void>[] = []

  for (let i = 0; i < poolSize; i++) {
    workers.push(workerLoop())
  }

  await Promise.all(workers)
  return results
}

/**
 * Fire tasks asynchronously after the current tick or HTTP response.
 *
 * When invoked inside an active Stacks `defer()` scope (HTTP request or
 * `withoutDefer()`), tasks are registered with `defer()`. Otherwise they
 * run on the next microtask without blocking the caller.
 */
function deferTasks(
  tasks: ConcurrencyTask<unknown> | readonly ConcurrencyTask<unknown>[] | Record<string, ConcurrencyTask<unknown>>,
): void {
  const taskList: ConcurrencyTask<unknown>[] = typeof tasks === 'function'
    ? [tasks]
    : Array.isArray(tasks)
      ? [...tasks]
      : Object.values(tasks)

  if (taskList.length === 0) return

  if (isInsideDeferScope()) {
    for (const task of taskList) {
      defer(async () => {
        await task()
      })
    }

    return
  }

  queueMicrotask(() => {
    void Promise.allSettled(
      taskList.map(task => Promise.resolve().then(() => task())),
    )
  })
}

export interface ConcurrencyDriverHandle {
  run: typeof run
  map: typeof map
  defer: typeof deferTasks
}

export function driver(name: ConcurrencyDriver): ConcurrencyDriverHandle {
  const boundRun: typeof run = ((
    tasks: readonly ConcurrencyTask<unknown>[] | Record<string, ConcurrencyTask<unknown>>,
    options: ConcurrencyRunOptions = {},
  ) => run(tasks as readonly ConcurrencyTask<unknown>[], { ...options, driver: name })) as typeof run

  return {
    run: boundRun,
    map: name === 'sync'
      ? async (items, fn, options) => {
          normalizeConcurrency(options?.concurrency)
          return map(items, fn, { concurrency: 1 })
        }
      : map,
    defer: deferTasks,
  }
}

export const Concurrency: {
  run: typeof run
  map: typeof map
  defer: typeof deferTasks
  driver: typeof driver
} = {
  run,
  map,
  defer: deferTasks,
  driver,
}
