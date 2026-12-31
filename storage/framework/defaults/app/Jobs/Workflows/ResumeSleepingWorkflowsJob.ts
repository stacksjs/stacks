import type { DatabaseWorkflowStore, WorkflowDefinition, WorkflowRegistry, WorkflowStore } from '@stacksjs/queue'
import { log } from '@stacksjs/logging'
import { Job, Workflow } from '@stacksjs/queue'
import { jobTablesExist } from '../Support'

/** On `globalThis`: the app and the scheduler can load this file from different copies of the defaults. */
const REGISTRY = Symbol.for('@stacksjs/defaults:scheduledWorkflows')
const defaultWorkflowRegistry = (globalThis as { [REGISTRY]?: Map<string, WorkflowDefinition<any, any>> })[REGISTRY] ??= new Map()

/**
 * Register a durable workflow definition so `ResumeSleepingWorkflowsJob` can
 * automatically resume executions that are due, or whose process stopped.
 */
export function registerScheduledWorkflow(workflow: WorkflowDefinition<any, any>): void {
  defaultWorkflowRegistry.set(workflow.name, workflow)
}

/** Return the process-wide workflow registry used by `ResumeSleepingWorkflowsJob`. */
export function getScheduledWorkflowRegistry(): Map<string, WorkflowDefinition<any, any>> {
  return defaultWorkflowRegistry
}

export interface ResumeSleepingWorkflowsJobPayload {
  registry?: WorkflowRegistry
  store?: WorkflowStore
  now?: number | (() => number)
}

/**
 * Resume durable workflows whose sleep is over, whose signal arrived or timed
 * out, or whose process stopped before they finished.
 *
 * Does nothing without the tables a `DatabaseWorkflowStore` keeps them in. The
 * framework runs it every minute once a workflow is registered with
 * `registerScheduledWorkflow()`.
 */
export default new Job({
  name: 'Workflows/ResumeSleepingWorkflowsJob',
  description: 'Resume durable workflows that are due or were interrupted',
  queue: 'default',
  tries: 2,
  backoff: [30],

  async handle(payload?: ResumeSleepingWorkflowsJobPayload) {
    const registry = payload?.registry ?? defaultWorkflowRegistry
    const store = payload?.store ?? Workflow.getDefaultStore()
    // Asked first, because the store creates its tables when they are missing.
    const { executionsTable, stepsTable } = store as Partial<DatabaseWorkflowStore>

    if (executionsTable && stepsTable && !await jobTablesExist(executionsTable, stepsTable)) {
      log.debug('[workflows] ResumeSleepingWorkflowsJob skipped: workflow tables not migrated yet')
      return { resumed: 0, executions: [], skipped: true }
    }

    const resumed = await Workflow.resumeDue(registry, {
      store,
      ...(payload?.now !== undefined ? { now: payload.now } : {}),
    })
    if (resumed.length > 0)
      log.info(`[workflows] resumed ${resumed.length} workflow(s)`)
    return {
      resumed: resumed.length,
      executions: resumed,
    }
  },
})
