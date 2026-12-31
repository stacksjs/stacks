/**
 * How a package runs an action by name.
 *
 * Running an action belongs to `@stacksjs/actions`: it resolves the action
 * file and spawns it. But three packages need to ask for that without being
 * the action layer -
 *
 *   - `@stacksjs/queue`, when a job names an action instead of handing over a
 *     function
 *   - `@stacksjs/scheduler`, for `Schedule.action('...')`
 *   - `@stacksjs/dns`, whose `addDomain` / `removeDomain` shell out to the
 *     domain actions
 *
 * and `@stacksjs/actions` imports all three. Importing it back closed a cycle
 * in every case. So the capability is declared here, in a package that depends
 * on nothing that can lead back, and the action layer supplies it by the act of
 * being imported at all.
 */

import type { Action } from '@stacksjs/enums'
import type { ActionOptions } from '@stacksjs/types'

/**
 * The options a runner accepts, matching `runAction`'s own second parameter.
 * `DeployOptions` and friends are interfaces, so a structural stand-in like
 * `Record<string, unknown>` would not accept them.
 */
export type ActionRunner = (action: Action | string, options?: ActionOptions) => Promise<unknown>

let registered: ActionRunner | null = null
let registrationVersion = 0

/**
 * Supply the runner. Called by `@stacksjs/actions` on import; an application
 * embedding any of these packages on its own can call it with a runner of its
 * own, or pass `null` to clear it.
 */
export function setActionRunner(runner: ActionRunner | null): void {
  registrationVersion++
  registered = runner
}

/** Clear any registered or cached action runner. */
export function resetActionRunner(): void {
  setActionRunner(null)
}

/** The registered runner, if the action layer has been loaded. */
export function getActionRunner(): ActionRunner | null {
  return registered
}

function isModuleNotFoundError(error: unknown, specifier: string): boolean {
  if (!error || typeof error !== 'object')
    return false

  const err = error as { code?: unknown, message?: unknown, specifier?: unknown }
  const code = typeof err.code === 'string' ? err.code : ''
  const message = typeof err.message === 'string' ? err.message : ''
  const missingCode = code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND' || code === 'ResolveMessage'
  if (!missingCode && !/Cannot find (?:module|package)\b/i.test(message))
    return false
  if (typeof err.specifier === 'string')
    return err.specifier === specifier

  return message.includes(specifier) || message.includes('@stacksjs/actions')
}

/**
 * Run an action by name.
 *
 * Prefers whatever registered itself. Falls back to importing the action
 * package directly, because a worker or a scheduler process can reach a task
 * before anything has pulled the action layer in - that import is the old
 * behaviour, kept so this cannot break a caller that was working.
 *
 * When neither is available it throws. Silently doing nothing would leave a
 * job marked complete, or a scheduled task reported as run, with its work
 * undone - the one outcome these callers must never produce.
 */
export async function runNamedAction<TResult = unknown>(action: Action | string, options?: ActionOptions): Promise<TResult> {
  if (registered)
    return await registered(action, options) as TResult

  const version = registrationVersion
  const actionsPackage = '@stacksjs/actions/run-action'
  let loaded: { runAction?: ActionRunner } | null = null

  try {
    loaded = await import(actionsPackage) as { runAction?: ActionRunner }
  }
  catch (cause) {
    const runner = getActionRunner()
    if (runner)
      return await runner(action, options) as TResult

    if (!isModuleNotFoundError(cause, actionsPackage)) {
      throw new Error(
        `Failed to load ${actionsPackage} while running action "${action}": `
        + `${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      )
    }
  }

  // Import yields control, allowing an embedding application to install a runner.
  const runner = getActionRunner()
  if (runner)
    return await runner(action, options) as TResult

  if (loaded?.runAction) {
    // A reset during import clears the cache even for this in-flight lookup.
    if (version === registrationVersion)
      registered = loaded.runAction
    return await loaded.runAction(action, options) as TResult
  }

  throw new Error(
    `Asked to run the action "${action}", but no action runner is available. `
    + `Import @stacksjs/actions in this process, or register one with `
    + `setActionRunner() from @stacksjs/action-runner.`,
  )
}
