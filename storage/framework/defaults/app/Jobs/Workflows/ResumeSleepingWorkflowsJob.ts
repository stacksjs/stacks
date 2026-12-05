import type { WorkflowDefinition, WorkflowRegistry, WorkflowStore } from '@stacksjs/queue'
import { log } from '@stacksjs/logging'
import { Job, Workflow } from '@stacksjs/queue'

function isMissingTableError(err: unknown): boolean {
  const e = err as { message?: string, code?: string } | null
  const msg = String(e?.message ?? err ?? '').toLowerCase()
  return e?.code === '42P01'
    || e?.code === 'ER_NO_SUCH_TABLE'
    || msg.includes('no such table')
    || msg.includes("doesn't exist")
    || /relation "[^"]*" does not exist/i.test(msg)
}

const defaultWorkflowRegistry = new Map<string, WorkflowDefinition<any, any>>()

/**
 * Register a durable workflow definition so `ResumeSleepingWorkflowsJob` can
 * automatically resume sleeping executions when their `wakeAt` timer fires.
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
 * Resume all durable workflows in `'sleeping'` status whose `wakeAt <= now`.
 *
 * Cleanly no-ops when the `workflow_executions` / `workflow_steps` tables have
 * not been migrated yet.
 */
export default new Job({
  name: 'Workflows/ResumeSleepingWorkflowsJob',
  description: 'Resume durable workflows whose sleep timers are due',
  queue: 'default',
  tries: 2,
  backoff: [30],

  async handle(payload?: ResumeSleepingWorkflowsJobPayload) {
    const registry = payload?.registry ?? defaultWorkflowRegistry
    try {
      const resumed = await Workflow.resumeDueSleeping(registry, {
        ...(payload?.store ? { store: payload.store } : {}),
        ...(payload?.now !== undefined ? { now: payload.now } : {}),
      })
      if (resumed.length > 0)
        log.info(`[workflows] resumed ${resumed.length} due sleeping workflow(s)`)
      return {
        resumed: resumed.length,
        executions: resumed,
      }
    }
    catch (err) {
      if (isMissingTableError(err)) {
        log.debug('[workflows] ResumeSleepingWorkflowsJob skipped: workflow tables not migrated yet')
        return { resumed: 0, executions: [], skipped: true }
      }
      throw err
    }
  },
})
