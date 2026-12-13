/**
 * Boot the application in this process, as every entry point that runs
 * application code does: globals, then the app's event listeners, then its
 * gates (`injectGlobalAutoImports`). Handed to `loadCommands` as `boot`, so an
 * application command gets it right before its action runs and a built-in
 * command never pays for it.
 */
export async function bootApplication(): Promise<void> {
  const { injectGlobalAutoImports } = await import('@stacksjs/server')
  await injectGlobalAutoImports()
}
