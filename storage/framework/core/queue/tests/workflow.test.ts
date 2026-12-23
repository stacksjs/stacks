import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireDbConfigLock } from '@stacksjs/database'
import { ensureDatabaseConfigLoaded, initializeDbConfig, resolvedDatabaseConfig } from '@stacksjs/database/runtime'
import {
  DatabaseWorkflowStore,
  defineWorkflow,
  MemoryWorkflowStore,
  Workflow,
  WorkflowTimeoutError,
} from '../src/workflow'

const dir = mkdtempSync(join(tmpdir(), 'stacks-workflow-db-'))
const file = join(dir, 'workflow.sqlite')

let release: () => void
let previous: ReturnType<typeof resolvedDatabaseConfig>

beforeAll(async () => {
  release = await acquireDbConfigLock()
  await ensureDatabaseConfigLoaded()
  previous = resolvedDatabaseConfig()
  initializeDbConfig({
    database: {
      default: 'sqlite',
      connections: { ...previous.connections, sqlite: { database: file } },
      queryLogging: { enabled: false },
    },
  })
})

afterAll(() => {
  initializeDbConfig({ database: { default: previous.driver, connections: previous.connections } })
  release()
  rmSync(dir, { recursive: true, force: true })
})

describe('durable multi-step workflows (MemoryWorkflowStore)', () => {
  test('memoizes completed steps across sleep pause & resume without re-executing them', async () => {
    const store = new MemoryWorkflowStore()
    let currentTime = 1_000_000
    const now = () => currentTime
    const executed: string[] = []

    const onboarding = defineWorkflow<{ email: string }, { welcomeId: string, reminderId: string }>({
      name: 'onboarding',
      async handle(ctx, input) {
        const welcomeId = await ctx.step('send-welcome', () => {
          executed.push('send-welcome')
          return `welcome:${input.email}`
        })

        await ctx.sleep(60_000, 'wait-one-minute')

        const reminderId = await ctx.step('send-reminder', () => {
          executed.push('send-reminder')
          return `reminder:${input.email}`
        })

        return { welcomeId, reminderId }
      },
    })

    const started = await Workflow.start(onboarding, { email: 'ada@example.com' }, { store, now })
    expect(started.status).toBe('sleeping')
    expect(started.wakeAt).toBe(1_060_000)
    expect(executed).toEqual(['send-welcome'])

    // Resuming BEFORE wakeAt keeps workflow sleeping without re-running step 1
    currentTime = 1_030_000
    const stillSleeping = await Workflow.resume(started.id, onboarding, { store, now })
    expect(stillSleeping.status).toBe('sleeping')
    expect(executed).toEqual(['send-welcome'])

    // resumeDueSleeping before wakeAt does nothing
    const dueEarly = await Workflow.resumeDueSleeping({ onboarding }, { store, now })
    expect(dueEarly).toHaveLength(0)

    // Advance clock to wakeAt and wake via resumeDueSleeping
    currentTime = 1_060_000
    const resumed = await Workflow.resumeDueSleeping([onboarding], { store, now })
    expect(resumed).toHaveLength(1)
    expect(resumed[0]!.status).toBe('completed')
    expect(resumed[0]!.output).toEqual({
      welcomeId: 'welcome:ada@example.com',
      reminderId: 'reminder:ada@example.com',
    })
    // Step 1 was memoized and NEVER ran twice!
    expect(executed).toEqual(['send-welcome', 'send-reminder'])

    const inspected = await Workflow.status(started.id, { store })
    expect(inspected?.status).toBe('completed')
    expect(inspected?.steps.map(s => s.stepName)).toEqual(['send-welcome', 'wait-one-minute', 'send-reminder'])
  })

  test('pauses on waitForSignal(), delivers payload on Workflow.signal(), and supports WorkflowTimeoutError', async () => {
    const store = new MemoryWorkflowStore()
    let currentTime = 5_000_000
    const now = () => currentTime

    const approvalFlow = defineWorkflow<{ docId: number }, { approvedBy: string }>({
      name: 'approval',
      async handle(ctx, input) {
        await ctx.step('notify-reviewer', () => ({ notified: input.docId }))
        const decision = await ctx.waitForSignal<{ approvedBy: string }>('manager-approval', { timeoutMs: 30_000 })
        return { approvedBy: decision.approvedBy }
      },
    })

    // 1) Happy path with signal
    const waiting = await Workflow.start(approvalFlow, { docId: 101 }, { store, now })
    expect(waiting.status).toBe('waiting')
    expect(waiting.waitingForSignal).toBe('manager-approval')
    expect(waiting.signalTimeoutAt).toBe(5_030_000)

    await Workflow.signal(waiting.id, 'manager-approval', { approvedBy: 'grace' }, { store, now })
    const done = await Workflow.resume(waiting.id, approvalFlow, { store, now })
    expect(done.status).toBe('completed')
    expect(done.output).toEqual({ approvedBy: 'grace' })

    // 2) Timeout path throws WorkflowTimeoutError (catchable inside workflow OR failing workflow)
    let caughtTimeout: unknown = null
    const timeoutHandlingFlow = defineWorkflow<{ docId: number }, { timedOut: boolean }>({
      name: 'approval-timeout',
      async handle(ctx) {
        try {
          await ctx.waitForSignal('never-arrives', { timeoutMs: 10_000 })
          return { timedOut: false }
        }
        catch (err) {
          caughtTimeout = err
          throw err
        }
      },
    })

    const w2 = await Workflow.start(timeoutHandlingFlow, { docId: 202 }, { store, now })
    expect(w2.status).toBe('waiting')

    currentTime += 15_000
    const timedOutExec = await Workflow.resume(w2.id, timeoutHandlingFlow, { store, now })
    expect(caughtTimeout).toBeInstanceOf(WorkflowTimeoutError)
    expect((caughtTimeout as WorkflowTimeoutError).signalName).toBe('never-arrives')
    expect(timedOutExec.status).toBe('failed')
    expect(timedOutExec.errorName).toBe('WorkflowTimeoutError')
  })

  test('executes automatic reverse-LIFO saga compensation on permanent step failure (and across retries)', async () => {
    const store = new MemoryWorkflowStore()
    const trace: string[] = []
    let chargeAttempts = 0

    const checkoutSaga = defineWorkflow<{ orderId: string }, { done: boolean }>({
      name: 'checkout-saga',
      async handle(ctx, input) {
        await ctx.step(
          'reserve-inventory',
          () => {
            trace.push('do:inventory')
            return { reservationId: `res_${input.orderId}` }
          },
          {
            compensate: (res) => {
              trace.push(`undo:inventory:${res.reservationId}`)
            },
          },
        )

        await ctx.step(
          'create-shipment',
          () => {
            trace.push('do:shipment')
            return { shipmentId: `ship_${input.orderId}` }
          },
          {
            compensate: (ship) => {
              trace.push(`undo:shipment:${ship.shipmentId}`)
            },
          },
        )

        await ctx.step(
          'charge-card',
          () => {
            chargeAttempts++
            trace.push(`do:charge:${chargeAttempts}`)
            throw new Error('card declined')
          },
          { retries: 2 },
        )

        return { done: true }
      },
    })

    const result = await Workflow.start(checkoutSaga, { orderId: 'ORD-9' }, { store })
    expect(chargeAttempts).toBe(3) // 1 initial + 2 retries
    expect(result.status).toBe('compensated')
    expect(result.error).toBe('card declined')
    expect(trace).toEqual([
      'do:inventory',
      'do:shipment',
      'do:charge:1',
      'do:charge:2',
      'do:charge:3',
      'undo:shipment:ship_ORD-9',
      'undo:inventory:res_ORD-9',
    ])
    expect(result.compensations.map(c => ({ stepName: c.stepName, status: c.status }))).toEqual([
      { stepName: 'create-shipment', status: 'completed' },
      { stepName: 'reserve-inventory', status: 'completed' },
    ])
  })

  test('marks workflow failed and records compensation trace when a compensation callback throws', async () => {
    const store = new MemoryWorkflowStore()
    const failingCompSaga = defineWorkflow<Record<string, never>, void>({
      name: 'failing-comp',
      async handle(ctx) {
        await ctx.step('step-1', () => 'ok', {
          compensate: () => { throw new Error('undo failed') },
        })
        await ctx.step('step-2', () => { throw new Error('boom') })
      },
    })

    const result = await Workflow.start(failingCompSaga, {}, { store })
    expect(result.status).toBe('failed')
    expect(result.error).toBe('boom')
    expect(result.compensations).toHaveLength(1)
    expect(result.compensations[0]).toMatchObject({
      stepName: 'step-1',
      status: 'failed',
      error: 'undo failed',
    })
  })

  test('cancels a waiting/sleeping workflow cleanly', async () => {
    const store = new MemoryWorkflowStore()
    const sleeper = defineWorkflow<Record<string, never>, string>({
      name: 'cancellable',
      async handle(ctx) {
        await ctx.sleep(60_000)
        return 'never'
      },
    })

    const exec = await Workflow.start(sleeper, {}, { store })
    expect(exec.status).toBe('sleeping')

    const cancelled = await Workflow.cancel(exec.id, { store })
    expect(cancelled?.status).toBe('cancelled')

    const resumed = await Workflow.resume(exec.id, sleeper, { store, now: Date.now() + 120_000 })
    expect(resumed.status).toBe('cancelled')
  })
})

describe('DatabaseWorkflowStore (SQLite persistence)', () => {
  test('persists executions, steps, sleeps, signals, and compensations across store instances', async () => {
    const storeA = new DatabaseWorkflowStore()
    const storeB = new DatabaseWorkflowStore()
    let clock = 10_000_000
    const now = () => clock
    const runs: string[] = []

    const dbFlow = defineWorkflow<{ order: string }, { total: number }>({
      name: 'db-order-flow',
      async handle(ctx, input) {
        const quoted = await ctx.step('quote', () => {
          runs.push('quote')
          return { amount: 42, order: input.order }
        })
        await ctx.sleep(5_000, 'cooling-off')
        const bonus = await ctx.waitForSignal<{ extra: number }>('apply-bonus')
        const final = await ctx.step('finalize', () => {
          runs.push('finalize')
          return { total: quoted.amount + bonus.extra }
        })
        return final
      },
    })

    const s1 = await Workflow.start(dbFlow, { order: 'DB-1' }, { store: storeA, now })
    expect(s1.status).toBe('sleeping')
    expect(runs).toEqual(['quote'])

    // Resume from a brand new DatabaseWorkflowStore instance (simulating process restart)
    clock += 5_000
    const woken = await Workflow.resumeDueSleeping(new Map([[dbFlow.name, dbFlow]]), { store: storeB, now })
    expect(woken).toHaveLength(1)
    expect(woken[0]!.status).toBe('waiting')
    expect(woken[0]!.waitingForSignal).toBe('apply-bonus')
    expect(runs).toEqual(['quote']) // memoized from SQLite!

    // Signal with immediate resume
    const done = await Workflow.signal(s1.id, 'apply-bonus', { extra: 8 }, { store: storeB, workflow: dbFlow, now })
    expect(done.status).toBe('completed')
    expect(done.output).toEqual({ total: 50 })
    expect(runs).toEqual(['quote', 'finalize'])

    const status = await Workflow.status(s1.id, { store: storeA })
    expect(status?.status).toBe('completed')
    expect(status?.steps.length).toBe(4)
  })

  test('signals that arrive together are all kept', async () => {
    for (const store of [new MemoryWorkflowStore(), new DatabaseWorkflowStore()]) {
      const names = Array.from({ length: 8 }, (_, i) => `approval-${i}`)
      const flow = defineWorkflow<undefined, string[]>({
        name: 'gather-approvals',
        async handle(ctx) {
          const answers: string[] = []
          for (const name of names)
            answers.push(await ctx.waitForSignal<string>(name))
          return answers
        },
      })
      const started = await Workflow.start(flow, undefined, { store })
      await Promise.all(names.map(name => Workflow.signal(started.id, name, `${name}:yes`, { store })))
      const done = await Workflow.resume(started.id, flow, { store })
      expect(done.status).toBe('completed')
      expect(done.output).toEqual(names.map(name => `${name}:yes`))
    }
  })
})
