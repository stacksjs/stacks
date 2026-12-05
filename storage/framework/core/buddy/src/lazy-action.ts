let cachedRunAction: typeof import('@stacksjs/actions/run-action').runAction | undefined

/**
 * Lazy wrapper around `@stacksjs/actions/run-action` so command modules don't
 * pull in `@stacksjs/actions` (or its transitive dependencies) during CLI
 * registration (`buddy --help`, `buddy list`).
 */
export async function lazyRunAction(
  ...args: Parameters<typeof import('@stacksjs/actions/run-action').runAction>
): ReturnType<typeof import('@stacksjs/actions/run-action').runAction> {
  if (!cachedRunAction)
    cachedRunAction = (await import('@stacksjs/actions/run-action')).runAction
  return cachedRunAction(...args)
}
