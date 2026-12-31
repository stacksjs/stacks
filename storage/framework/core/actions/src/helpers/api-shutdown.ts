import { log } from '@stacksjs/logging/runtime'
import { runShutdownHooks } from '@stacksjs/router'

export interface ApiShutdownOptions {
  /** The longest the process may take to stop; it exits then whatever is still running. */
  graceMs: number
  exit: (code: number) => void
  /** What else has to stop with the server. Defaults to the router's shutdown hooks. */
  hooks?: () => Promise<void>
}

async function drainDeferredWork(timeoutMs: number): Promise<void> {
  try {
    const routerMod = await import('@stacksjs/router') as {
      drainDeferredCallbacks?: (timeoutMs?: number) => Promise<boolean | void>
      runDeferredCallbacks?: (hadError?: boolean) => Promise<void>
    }

    if (typeof routerMod.drainDeferredCallbacks === 'function') {
      await routerMod.drainDeferredCallbacks(timeoutMs)
      return
    }

    if (typeof routerMod.runDeferredCallbacks === 'function') {
      await routerMod.runDeferredCallbacks(false)
      return
    }
  }
  catch {
    // Best-effort deferred drain
  }

  try {
    const utilsMod = await import('@stacksjs/utils') as {
      drainDeferredCallbacks?: (timeoutMs?: number) => Promise<boolean | void>
      runDeferredCallbacks?: (hadError?: boolean) => Promise<void>
    }
    if (typeof utilsMod.drainDeferredCallbacks === 'function')
      await utilsMod.drainDeferredCallbacks(timeoutMs)
    else if (typeof utilsMod.runDeferredCallbacks === 'function')
      await utilsMod.runDeferredCallbacks(false)
  }
  catch {
    // Best-effort deferred drain
  }
}

/**
 * Stop the production API server (stacksjs/stacks#3034).
 *
 * The zero-downtime cutover sends the old release SIGTERM. It stops accepting
 * connections and lets in-flight requests finish, drains deferred callbacks,
 * runs the shutdown hooks (`route.stopping`), and flushes logs. All work shares
 * the grace window, and the process exits when everything completes or when the
 * grace window runs out, so a stuck keep-alive or a hanging hook cannot ride
 * into systemd's SIGKILL.
 */
export async function shutDownApiServer(server: { stop: () => unknown } | undefined, options: ApiShutdownOptions): Promise<void> {
  let exited = false
  const exit = (): void => {
    if (exited)
      return

    exited = true
    options.exit(0)
  }

  const deadline = setTimeout(exit, options.graceMs)
  deadline.unref?.()

  await Promise.allSettled([
    (options.hooks ?? runShutdownHooks)(),
    drainDeferredWork(options.graceMs),
    Promise.resolve().then(() => server?.stop()),
  ])
  await Promise.allSettled([
    Promise.resolve().then(() => log.flush?.()),
  ])
  clearTimeout(deadline)
  exit()
}
