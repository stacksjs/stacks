import type { DevOptions } from '@stacksjs/types'
import { Action } from '@stacksjs/enums'
import { runAction } from '../helpers'

export async function runDevServer(options: DevOptions): Promise<void> {
  await runAction(Action.Dev, options)
}

/**
 * Start the frontend dev server, and fail when it does not start.
 *
 * The views entry is imported in this process, so `runAction` reports a module
 * that could not load (an STX older than the framework expects, say) as an
 * `err` result. That result used to be dropped here: `buddy dev:frontend`
 * printed nothing, exited 0 and left no server, and `buddy dev` announced a
 * frontend URL that never answered.
 */
export async function runFrontendDevServer(options: DevOptions): Promise<void> {
  const result = await runAction(Action.Dev, options)
  if (result.isErr)
    throw result.error
}

export async function runBackendDevServer(options: DevOptions): Promise<void> {
  await runApiDevServer(options)
}

export async function runApiDevServer(options: DevOptions): Promise<void> {
  await runAction(Action.DevApi, options)
}

export async function runComponentsDevServer(options: DevOptions): Promise<void> {
  await runAction(Action.DevComponents, options)
}

export async function runDashboardDevServer(options: DevOptions): Promise<void> {
  const result = await runAction(Action.DevDashboard, options)
  if (result.isErr)
    throw result.error
}

/**
 * Become the dashboard server. For `buddy dev:dashboard` and `buddy dev --dashboard`,
 * which start this one server and nothing else: the dashboard supervises itself, so
 * a CLI process kept alive beside it would only be a third of its idle memory.
 * `buddy dev` runs several servers and keeps using `runDashboardDevServer`.
 */
export async function becomeDashboardDevServer(options: DevOptions): Promise<void> {
  const result = await runAction(Action.DevDashboard, { ...options, replaceProcess: true })
  if (result.isErr)
    throw result.error
}

export async function runSystemTrayDevServer(options: DevOptions): Promise<void> {
  await runAction(Action.DevSystemTray, options)
}

export async function runDesktopDevServer(options: DevOptions): Promise<void> {
  await runAction(Action.DevDesktop, options)
}

export async function runDocsDevServer(options: DevOptions): Promise<void> {
  await runAction(Action.DevDocs, options)
}

/**
 * The scheduler, run beside the dev servers: what `buddy schedule:run` runs,
 * so app/Scheduler.ts and job rates fire during local use (#3366).
 */
export async function runScheduleDevServer(options: DevOptions): Promise<void> {
  await runAction(Action.ScheduleRun, options)
}
