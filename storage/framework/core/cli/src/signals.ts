/**
 * Signal-handler registry.
 *
 * Multiple buddy commands and long-running framework subsystems each
 * need to clean up when the user hits Ctrl+C. Wiring `process.on('SIGINT', …)`
 * directly stacks listeners forever — once a process has run several
 * commands in sequence (e.g. tests that spawn `buddy …` repeatedly,
 * or an interactive REPL session), every Ctrl+C fires N callbacks in
 * undefined order, often racing each other to clean up the same
 * resources twice.
 *
 * This module is the single source of truth: callers register a named
 * cleanup via `onSignal('mycommand', cleanup)` and the registry guarantees
 * each name has exactly one active handler. Replacing or removing is
 * O(1) and idempotent.
 */

import process from 'node:process'

type Signal = 'SIGINT' | 'SIGTERM' | 'SIGHUP'
const SIGNALS: readonly Signal[] = ['SIGINT', 'SIGTERM', 'SIGHUP']

/** name → cleanup */
const handlers = new Map<string, () => void | Promise<void>>()

/**
 * One installed listener per signal, attached only while at least one cleanup
 * handler is registered. Detached automatically when `handlers.size === 0` so
 * default OS signal termination is restored once cleanups are disposed.
 */
const listeners = new Map<Signal, () => void>()
let shuttingDown = false

function detachListeners(): void {
  for (const [sig, listener] of listeners)
    process.off(sig, listener)
  listeners.clear()
}

function uninstallIfEmpty(): void {
  if (handlers.size === 0)
    detachListeners()
}

function installIfNeeded(): void {
  if (listeners.size > 0) return

  for (const sig of SIGNALS) {
    const listener = async () => {
      if (shuttingDown) return

      shuttingDown = true
      // Snapshot handlers so cleanups that dispose themselves don't mutate iteration
      const snapshot = [...handlers.entries()]

      try {
        // Run cleanups in registration order so dependencies (e.g. "stop
        // accepting requests" before "drain the queue") fire correctly.
        // Errors from one cleanup don't block the next — this is a
        // best-effort shutdown path, not a transactional one.
        for (const [name, fn] of snapshot) {
          try {
            await fn()
          }
          catch (err) {
            // eslint-disable-next-line no-console
            console.error(`[signals] cleanup '${name}' threw:`, err)
          }
        }
      }
      finally {
        handlers.clear()
        detachListeners()
        shuttingDown = false
      }
      // Re-raise the signal so default OS termination semantics apply after
      // cleanups finish (unless another external listener is still attached).
      if (process.listenerCount(sig) === 0) {
        try {
          process.kill(process.pid, sig)
        }
        catch {
          process.exit(128 + (sig === 'SIGINT' ? 2 : sig === 'SIGTERM' ? 15 : 1))
        }
      }
    }
    listeners.set(sig, listener)
    process.on(sig, listener)
  }
}

/**
 * Register or replace the cleanup for `name`. Returns a disposer that
 * un-registers this specific cleanup; useful in tests to avoid leaking
 * across spec files.
 *
 * @example
 * ```ts
 * import { onSignal } from '@stacksjs/cli'
 *
 * const dispose = onSignal('queue-worker', async () => {
 *   await worker.drain()
 * })
 *
 * // Later, if the worker stops on its own:
 * dispose()
 * ```
 */
export function onSignal(name: string, cleanup: () => void | Promise<void>): () => void {
  // Two registrations can reuse the same callback but have independent lifetimes.
  const registration = () => cleanup()
  handlers.set(name, registration)
  installIfNeeded()
  return () => {
    if (handlers.get(name) === registration) {
      handlers.delete(name)
      uninstallIfEmpty()
    }
  }
}

/**
 * Drop a registered handler by name. Equivalent to invoking the disposer
 * returned by `onSignal`, but useful when the disposer wasn't kept.
 */
export function offSignal(name: string): void {
  handlers.delete(name)
  uninstallIfEmpty()
}

/**
 * Snapshot of currently-registered handler names — primarily for tests
 * that want to assert cleanup wiring is in place.
 */
export function listSignalHandlers(): string[] {
  return [...handlers.keys()]
}
