import type { DevOptions } from '@stacksjs/types'
import { Action } from '@stacksjs/enums'
import { runAction } from '../helpers'

/**
 * Run one dev server action, and fail when it fails.
 *
 * `runAction` reports a server that could not start, or crashed, as an `err`
 * result. Dropped, that printed nothing, exited 0 and left no server, and
 * `buddy dev` announced a URL that never answered. Being stopped is how a dev
 * server ends, not a failure.
 */
async function runServer(action: Action, options: DevOptions & { replaceProcess?: boolean }): Promise<void> {
  const result = await runAction(action, options)
  if (result.isErr && !/^Command terminated by SIG(?:INT|TERM)\b/.test(result.error.message))
    throw result.error
}

export async function runDevServer(options: DevOptions): Promise<void> {
  await runServer(Action.Dev, options)
}

/** Start the frontend dev server. Its views entry is imported in this process. */
export async function runFrontendDevServer(options: DevOptions): Promise<void> {
  await runServer(Action.Dev, options)
}

export async function runBackendDevServer(options: DevOptions): Promise<void> {
  await runApiDevServer(options)
}

export async function runApiDevServer(options: DevOptions): Promise<void> {
  await runServer(Action.DevApi, options)
}

export async function runComponentsDevServer(options: DevOptions): Promise<void> {
  await runServer(Action.DevComponents, options)
}

export async function runDashboardDevServer(options: DevOptions): Promise<void> {
  await runServer(Action.DevDashboard, options)
}

/**
 * Become the dashboard server. For `buddy dev:dashboard` and `buddy dev --dashboard`,
 * which start this one server and nothing else: the dashboard supervises itself, so
 * a CLI process kept alive beside it would only be a third of its idle memory.
 * `buddy dev` runs several servers and keeps using `runDashboardDevServer`.
 */
export async function becomeDashboardDevServer(options: DevOptions): Promise<void> {
  await runServer(Action.DevDashboard, { ...options, replaceProcess: true })
}

export async function runSystemTrayDevServer(options: DevOptions): Promise<void> {
  await runServer(Action.DevSystemTray, options)
}

export async function runDesktopDevServer(options: DevOptions): Promise<void> {
  await runServer(Action.DevDesktop, options)
}

export async function runDocsDevServer(options: DevOptions): Promise<void> {
  await runServer(Action.DevDocs, options)
}

/**
 * The scheduler, run beside the dev servers: what `buddy schedule:run` runs,
 * so app/Scheduler.ts and job rates fire during local use (#3366).
 */
export async function runScheduleDevServer(options: DevOptions): Promise<void> {
  await runServer(Action.ScheduleRun, options)
}
