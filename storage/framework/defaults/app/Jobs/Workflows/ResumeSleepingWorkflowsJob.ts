import type { WorkflowDefinition, WorkflowRegistry, WorkflowStore } from '@stacksjs/queue'
import { log } from '@stacksjs/logging'
import { Job, Workflow } from '@stacksjs/queue'
import { missingJobTable } from '../Support'

const defaultWorkflowRegistry = new Map<string, WorkflowDefinition<any, any>>()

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
 * Cleanly no-ops when the `workflow_executions` / `workflow_steps` tables have
 * not been migrated yet.
 */
export default new Job({
  name: 'Workflows/ResumeSleepingWorkflowsJob',
  description: 'Resume durable workflows that are due or were interrupted',
  queue: 'default',
  tries: 2,
  backoff: [30],

  async handle(payload?: ResumeSleepingWorkflowsJobPayload) {
    const registry = payload?.registry ?? defaultWorkflowRegistry
    try {
      const resumed = await Workflow.resumeDue(registry, {
        ...(payload?.store ? { store: payload.store } : {}),
        ...(payload?.now !== undefined ? { now: payload.now } : {}),
      })
      if (resumed.length > 0)
        log.info(`[workflows] resumed ${resumed.length} workflow(s)`)
      return {
        resumed: resumed.length,
        executions: resumed,
      }
    }
    catch (err) {
      if (missingJobTable(err, 'workflow_executions', 'workflow_steps')) {
        log.debug('[workflows] ResumeSleepingWorkflowsJob skipped: workflow tables not migrated yet')
        return { resumed: 0, executions: [], skipped: true }
      }
      throw err
    }
  },
})
