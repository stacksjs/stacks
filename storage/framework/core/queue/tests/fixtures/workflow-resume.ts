import type { WorkflowExecution, WorkflowStore } from '../../src/workflow'
import assert from 'node:assert/strict'
import { defineWorkflow, Workflow } from '../../src/workflow'

const MINUTE = 60_000

/** What `Workflow.resumeDue()` picks up, checked against either store. */
export async function checkWorkflowResume(store: WorkflowStore): Promise<void> {
  const ran: string[] = []
  const undone: string[] = []
  let failWith: Error | undefined
  const order = defineWorkflow<{ id: number }, string>({
    name: 'order',
    async handle(ctx) {
      await ctx.step('reserve', () => { ran.push('reserve'); return 'r1' }, { compensate: (value) => { undone.push(`release ${value}`) } })
      await ctx.step('charge', () => { ran.push('charge'); return 'c1' }, { compensate: (value, error) => { undone.push(`refund ${value}: ${(error as Error).message}`) } })
      const approval = await ctx.waitForSignal<{ by: string }>('approved', { timeoutMs: 10 * MINUTE })
      await ctx.step('ship', () => {
        ran.push('ship')
        if (failWith) throw failWith
      })
      return `shipped by ${approval.by}`
    },
  })
  const seed = async (id: string, patch: Partial<WorkflowExecution>): Promise<void> => {
    await Workflow.start(order, { id: 1 }, { store, id, now: 0 })
    await store.updateExecution(id, patch)
    ran.length = 0
  }

  // A signal sent without the workflow at hand is acted on by the next sweep.
  await seed('signalled', {})
  assert.deepEqual(await Workflow.resumeDue([order], { store, now: MINUTE }), [], 'nothing to wait for yet')
  await Workflow.signal('signalled', 'other', 1, { store, now: MINUTE })
  assert.deepEqual(await Workflow.resumeDue([order], { store, now: MINUTE }), [], 'another signal is not the one awaited')
  await Workflow.signal('signalled', 'approved', { by: 'Ada' }, { store, now: MINUTE })
  const [signalled] = await Workflow.resumeDue([order], { store, now: MINUTE })
  assert.equal(signalled?.output, 'shipped by Ada')
  assert.deepEqual(ran, ['ship'], 'finished steps are not run again')

  // A deadline that passes is noticed without anyone resuming.
  await seed('expired', {})
  const [expired] = await Workflow.resumeDue([order], { store, now: 11 * MINUTE })
  assert.equal(expired?.status, 'compensated')
  assert.equal(expired?.errorName, 'WorkflowTimeoutError')
  undone.length = 0

  // A process that stopped mid-run: left alone while it may be alive, then taken over.
  await seed('crashed', { status: 'running', waitingForSignal: null, signalTimeoutAt: null, signals: { approved: { by: 'Bo' } }, updatedAt: 20 * MINUTE })
  assert.deepEqual(await Workflow.resumeDue([order], { store, now: 22 * MINUTE }), [])
  assert.deepEqual(await Workflow.resumeDue([], { store, now: 40 * MINUTE }), [], 'an unknown workflow is left for a process that knows it')
  const sweeps = await Promise.all([1, 2, 3].map(() => Workflow.resumeDue([order], { store, now: 40 * MINUTE })))
  assert.equal(sweeps.flat().length, 1, 'one of several sweeps takes it')
  assert.equal(sweeps.flat()[0]?.output, 'shipped by Bo')
  assert.deepEqual(ran, ['ship'])

  // A process that stopped while rolling back: the rest is undone, and
  // nothing that was already undone is done again.
  await seed('unwinding', { status: 'compensating', error: 'no stock', errorName: 'StockError', signals: { approved: { by: 'Cy' } }, compensations: [{ stepName: 'charge', status: 'completed', at: 1 }], updatedAt: 40 * MINUTE })
  await store.saveStep({ ...(await store.getStep('unwinding', 'charge'))!, status: 'compensated' })
  const [unwound] = await Workflow.resumeDue([order], { store, now: 60 * MINUTE })
  assert.equal(unwound?.status, 'compensated')
  assert.equal(unwound?.error, 'no stock')
  assert.equal(unwound?.errorName, 'StockError')
  assert.deepEqual(ran, [], 'a rollback runs no steps')
  assert.deepEqual(undone, ['release r1'])
  assert.deepEqual(unwound?.compensations.map(entry => entry.stepName), ['charge', 'reserve'])

  // Each compensation is on record before the next one starts.
  failWith = new Error('carrier down')
  undone.length = 0
  await seed('failing', {})
  const failed = await Workflow.signal('failing', 'approved', { by: 'Di' }, { store, workflow: order, now: MINUTE })
  assert.equal(failed.status, 'compensated')
  assert.deepEqual(undone, ['refund c1: carrier down', 'release r1'])
}
