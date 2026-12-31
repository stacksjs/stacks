/**
 * Router lifecycle hooks (boot / shutdown) and split-router-instance detection.
 *
 * Extracted from `stacks-router.ts` so lifecycle state and hook execution
 * live in a small, self-contained module with zero routing dependencies.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { log } from '@stacksjs/logging/runtime'

// --- Split-router-instance detection (stacksjs/stacks#1975 / #1982) ---------
const ROUTER_INSTANCES_KEY = Symbol.for('@stacksjs/router:loaded-instances')
const loadedRouterInstances: Set<string> = ((globalThis as Record<symbol, unknown>)[ROUTER_INSTANCES_KEY] ??= new Set<string>()) as Set<string>
const MULTI_INSTANCE_WARNED_KEY = Symbol.for('@stacksjs/router:multi-instance-warned')

export function recordLoadedRouterInstance(modulePath: string): void {
  loadedRouterInstances.add(modulePath)
}

/**
 * Work to do once, after the routes are loaded and before the first request.
 */
export interface BootHook {
  /** Named, so a failure says which one failed rather than "a hook". */
  name: string
  run: () => void | Promise<void>
}

const bootHooks: BootHook[] = []

/** Hooks already run, so a second `serve()` in one process does not repeat them. */
const bootState: HookRun = {}

interface HookRun {
  running?: Promise<void>
  context?: AsyncLocalStorage<Promise<void>>
}

function runOnce(state: HookRun, run: () => Promise<void>): Promise<void> {
  const context = state.context ??= new AsyncLocalStorage<Promise<void>>()
  // Only a hook in this run would await itself. Independent callers must
  // still wait for the entire run, including hooks that have yet to start.
  if (state.running)
    return context.getStore() === state.running ? Promise.resolve() : state.running

  const running: Promise<void> = Promise.resolve().then(() => context.run(running, run))
  state.running = running
  return running
}

export function registerBootHook(name: string, run: () => void | Promise<void>): void {
  bootHooks.push({ name, run })
}

/**
 * Run every registered boot hook, once per process.
 */
export function runBootHooks(): Promise<void> {
  return runOnce(bootState, prepareServer)
}

async function prepareServer(): Promise<void> {
  for (const hook of bootHooks) {
    try {
      await hook.run()
    }
    catch (error) {
      // Logged and survived: optional preparation must not stop server boot.
      log.error(`[router] boot hook "${hook.name}" failed:`, error)
    }
  }
}

/** For tests, and for a process that genuinely re-boots. */
export function resetBootHooks(): void {
  bootHooks.length = 0
  bootState.running = undefined
}

/**
 * Work to do when the server is told to stop (stacksjs/stacks#3034).
 */
export interface ShutdownHook {
  /** Named, so a failure says which one failed rather than "a hook". */
  name: string
  run: () => void | Promise<void>
}

// On globalThis, like `route` itself: a module that registers through a
// second copy of this package still has to reach the list the server runs.
const SHUTDOWN_HOOKS_KEY = Symbol.for('@stacksjs/router:shutdown-hooks')

interface ShutdownHooks extends HookRun {
  hooks: ShutdownHook[]
}

function shutdownHooks(): ShutdownHooks {
  return ((globalThis as Record<symbol, unknown>)[SHUTDOWN_HOOKS_KEY] ??= { hooks: [] }) as ShutdownHooks
}

export function registerShutdownHook(name: string, run: () => void | Promise<void>): void {
  shutdownHooks().hooks.push({ name, run })
}

export function registerShutdownHookOnce(name: string, run: () => void | Promise<void>): void {
  const state = shutdownHooks()
  if (!state.hooks.some(hook => hook.name === name))
    state.hooks.push({ name, run })
}

/**
 * Run every registered shutdown hook, once per process; a second signal waits
 * on the same run.
 */
export function runShutdownHooks(): Promise<void> {
  const state = shutdownHooks()
  return runOnce(state, () => Promise.all(state.hooks.map(async (hook) => {
    try {
      await hook.run()
    }
    catch (error) {
      // Awaited: the process exits right after, and an unawaited log is lost.
      await log.error(`[router] shutdown hook "${hook.name}" failed:`, error)
    }
  })).then(() => {}))
}

/** For tests. */
export function resetShutdownHooks(): void {
  const state = shutdownHooks()
  state.hooks.length = 0
  state.running = undefined
}

/**
 * Warn (once per process) when more than one `@stacksjs/router` module has loaded
 * (stacksjs/stacks#1975 / #1982).
 */
export function warnOnMultipleRouterInstances(): boolean {
  if (loadedRouterInstances.size <= 1)
    return false

  const g = globalThis as Record<symbol, unknown>

  if (!g[MULTI_INSTANCE_WARNED_KEY]) {
    g[MULTI_INSTANCE_WARNED_KEY] = true
    const paths = [...loadedRouterInstances].map(p => `    - ${p}`).join('\n')
    log.warn(
      `${loadedRouterInstances.size} distinct @stacksjs/router modules loaded in one process; they now share one route `
      + `table (stacksjs/stacks#1982) so routing still works, but this is a duplicated install worth fixing. It usually `
      + `means an app vendors storage/framework/core AND installs the published @stacksjs/* dist, and a tsconfig \`paths\` `
      + `mapping (\`@stacksjs/* -> ./*/src\`) splits module resolution between core files and root files. See stacksjs/stacks#1975.\n`
      + `Loaded instances:\n${paths}`,
    )
  }

  return true
}
