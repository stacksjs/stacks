import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { withDisposableDatabase } from '@stacksjs/testing/disposable-database'
import { assertIsolatedOk, runIsolated } from '@stacksjs/testing/isolated'
import { defineWorkflow, MemoryWorkflowStore, Workflow } from '../src/workflow'
import { checkWorkflowResume } from './fixtures/workflow-resume'

describe('resuming interrupted workflows', () => {
  test('in memory', async () => {
    await checkWorkflowResume(new MemoryWorkflowStore())
  })

  test('in the database', async () => {
    await withDisposableDatabase('sqlite', async (database) => {
      assertIsolatedOk(await runIsolated(join(import.meta.dir, 'fixtures/workflow-resume-database.ts'), {
        cwd: database.directory,
        env: { ...database.env, APP_ENV: 'test' },
        envFile: false,
        preload: [],
        timeoutMs: 30_000,
      }), 'workflow resume OK')
    })
  }, 40_000)

  test('a store without the new methods still wakes its sleepers', async () => {
    const memory = new MemoryWorkflowStore()
    const store = {
      createExecution: memory.createExecution.bind(memory),
      getExecution: memory.getExecution.bind(memory),
      updateExecution: memory.updateExecution.bind(memory),
      listDueSleeping: memory.listDueSleeping.bind(memory),
      getStep: memory.getStep.bind(memory),
      listSteps: memory.listSteps.bind(memory),
      saveStep: memory.saveStep.bind(memory),
    }
    const wf = defineWorkflow({ name: 'nap', async handle(ctx) { await ctx.sleep(10); return 'awake' } })
    await Workflow.start(wf, undefined, { store, now: 0 })
    const [resumed] = await Workflow.resumeDue([wf], { store, now: 20 })
    expect(resumed?.output).toBe('awake')
  })

  test('one execution that cannot be resumed does not hold up the rest', async () => {
    const store = new MemoryWorkflowStore()
    const nap = (name: string) => defineWorkflow({ name, async handle(ctx) { await ctx.sleep(10); return name } })
    const bad = await Workflow.start(nap('bad'), undefined, { store, now: 0 })
    await Workflow.start(nap('good'), undefined, { store, now: 0 })
    const read = store.getExecution.bind(store)
    store.getExecution = async (id) => {
      if (id === bad.id) throw new Error('unreadable')
      return read(id)
    }
    const resumed = await Workflow.resumeDue([nap('bad'), nap('good')], { store, now: 20 })
    expect(resumed.map(execution => execution.output)).toEqual(['good'])
  })
})
