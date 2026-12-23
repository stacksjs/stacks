import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureOrm, releaseOrm } from 'bun-query-builder'
import { acquireDbConfigLock } from '@stacksjs/database'
import { db, ensureDatabaseConfigLoaded, initializeDbConfig, resolvedDatabaseConfig } from '@stacksjs/database/runtime'
import { defineModel } from '../src/define-model'
import { clearStateHistory, defineStateMachine, InvalidTransitionError } from '../src/state-machine'

const dir = mkdtempSync(join(tmpdir(), 'stacks-state-machine-'))
const file = join(dir, 'sm_test.sqlite')

let release: () => void
let previous: ReturnType<typeof resolvedDatabaseConfig>

const hookLog: string[] = []

const SmOrder: any = defineModel({
  name: 'SmOrder',
  table: 'sm_orders',
  primaryKey: 'id',
  autoIncrement: true,
  attributes: {
    total: { fillable: true },
    status: { fillable: true },
    fulfillment: { fillable: true },
    paid_at: { fillable: true, nullable: true },
  },
  states: {
    status: {
      initial: 'pending',
      transitions: {
        pending: ['paid', 'cancelled'],
        paid: ['shipped', 'refunded'],
        shipped: ['delivered'],
        delivered: [],
        cancelled: [],
        refunded: [],
      },
      guards: {
        'pending->paid': (order: any, ctx?: Record<string, unknown>) => {
          if (Number(order.total) <= 0) return 'Order total must be positive'
          if (ctx?.requireAuth && !ctx?.actor) return { allowed: false, reason: 'Actor required' }
          return true
        },
        'shipped': async (_order: any, ctx?: Record<string, unknown>) => {
          return ctx?.carrier ? true : false
        },
      },
      before: {
        'pending->paid': ({ model, from, to, context }) => {
          hookLog.push(`before:${from}->${to}:${String(context?.actor ?? 'anon')}`)
          model.paid_at = '2026-01-01T00:00:00.000Z'
        },
      },
      after: ({ field, from, to }) => {
        hookLog.push(`after:${field}:${from}->${to}`)
      },
      trackHistory: true,
    },
    fulfillment: {
      initial: 'unfulfilled',
      transitions: {
        unfulfilled: ['packing', 'cancelled'],
        packing: ['dispatched'],
        dispatched: ['received'],
      },
      trackHistory: true,
    },
  },
} as const)

const SmNoHistory: any = defineModel({
  name: 'SmNoHistory',
  table: 'sm_orders',
  primaryKey: 'id',
  autoIncrement: true,
  attributes: {
    total: { fillable: true },
    status: { fillable: true },
    fulfillment: { fillable: true },
  },
  states: {
    status: {
      initial: 'pending',
      transitions: {
        pending: ['paid'],
      },
      trackHistory: false,
    },
  },
} as const)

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
  configureOrm({ database: file })

  await db.unsafe(`
    CREATE TABLE sm_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      total INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      fulfillment TEXT,
      paid_at TEXT
    )
  `).execute()
})

beforeEach(() => {
  hookLog.length = 0
  clearStateHistory()
})

afterAll(() => {
  releaseOrm()
  initializeDbConfig({ database: { default: previous.driver, connections: previous.connections } })
  release()
  rmSync(dir, { recursive: true, force: true })
})

describe('declarative model state machines', () => {
  test('applies initial state defaults on Model.create() when omitted and rejects invalid initial states', async () => {
    const order = await SmOrder.create({ total: 100 })
    expect(order.status).toBe('pending')
    expect(order.fulfillment).toBe('unfulfilled')

    // Valid explicit initial state is accepted
    const prePaid = await SmOrder.create({ total: 50, status: 'paid' })
    expect(prePaid.status).toBe('paid')

    // Invalid explicit state throws InvalidTransitionError
    let caught: unknown
    try {
      await SmOrder.create({ total: 50, status: 'bogus_state' })
    }
    catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(InvalidTransitionError)
    expect((caught as InvalidTransitionError).field).toBe('status')
    expect((caught as InvalidTransitionError).to).toBe('bogus_state')
  })

  test('availableTransitions and canTransitionTo evaluate transition graph and guards', async () => {
    const zeroOrder = await SmOrder.create({ total: 0 })
    expect(zeroOrder.availableTransitions()).toEqual(['paid', 'cancelled'])
    expect(await zeroOrder.canTransitionTo('paid')).toBe(false)
    expect(await zeroOrder.canTransitionTo('cancelled')).toBe(true)
    expect(await zeroOrder.canTransitionTo('delivered')).toBe(false)

    const validOrder = await SmOrder.create({ total: 250 })
    expect(await validOrder.canTransitionTo('paid')).toBe(true)
    expect(await validOrder.canTransitionTo('paid', { requireAuth: true })).toBe(false)
    expect(await validOrder.canTransitionTo('paid', { requireAuth: true, actor: 'admin' })).toBe(true)
  })

  test('transitionTo runs guards, before hook, persists to DB, records history, and runs after hook', async () => {
    const order = await SmOrder.create({ total: 500 })

    await order.transitionTo('paid', { actor: 'user_42' })
    expect(order.status).toBe('paid')
    expect(order.paid_at).toBe('2026-01-01T00:00:00.000Z')
    expect(hookLog).toEqual([
      'before:pending->paid:user_42',
      'after:status:pending->paid',
    ])

    // Verify DB persistence and reloaded history
    const reloaded = await SmOrder.find(order.id)
    expect(reloaded.status).toBe('paid')
    expect(reloaded.paid_at).toBe('2026-01-01T00:00:00.000Z')

    // Async target guard on `shipped`
    expect(await reloaded.canTransitionTo('shipped')).toBe(false)
    expect(await reloaded.canTransitionTo('shipped', { carrier: 'ups' })).toBe(true)

    await reloaded.transitionTo('shipped', { carrier: 'ups' })
    expect(reloaded.status).toBe('shipped')

    const history = reloaded.stateHistory()
    expect(history).toHaveLength(2)
    expect(history[0]).toMatchObject({ from: 'pending', to: 'paid', context: { actor: 'user_42' } })
    expect(typeof history[0].at).toBe('string')
    expect(history[1]).toMatchObject({ from: 'paid', to: 'shipped', context: { carrier: 'ups' } })
  })

  test('throws InvalidTransitionError with from, to, field, reason on disallowed transitions or failed guards', async () => {
    const order = await SmOrder.create({ total: 0 })

    let guardErr: unknown
    try {
      await order.transitionTo('paid')
    }
    catch (err) {
      guardErr = err
    }
    expect(guardErr).toBeInstanceOf(InvalidTransitionError)
    expect(guardErr).toMatchObject({
      from: 'pending',
      to: 'paid',
      field: 'status',
      reason: 'Order total must be positive',
    })

    let graphErr: unknown
    try {
      await order.transitionTo('delivered')
    }
    catch (err) {
      graphErr = err
    }
    expect(graphErr).toBeInstanceOf(InvalidTransitionError)
    expect(graphErr).toMatchObject({
      from: 'pending',
      to: 'delivered',
      field: 'status',
    })
    expect((graphErr as InvalidTransitionError).reason).toContain('not allowed')
  })

  test('supports multi-field transitions via canTransitionFieldTo / transitionFieldTo / stateHistory(field)', async () => {
    const order = await SmOrder.create({ total: 100 })
    expect(order.availableTransitions('fulfillment')).toEqual(['packing', 'cancelled'])
    expect(await order.canTransitionFieldTo('fulfillment', 'packing')).toBe(true)
    expect(await order.canTransitionFieldTo('fulfillment', 'received')).toBe(false)

    await order.transitionFieldTo('fulfillment', 'packing', { warehouse: 'us-east' })
    await order.transitionFieldTo('fulfillment', 'dispatched')

    const reloaded = await SmOrder.find(order.id)
    expect(reloaded.fulfillment).toBe('dispatched')
    expect(reloaded.status).toBe('pending')

    const fulfillmentHistory = reloaded.stateHistory('fulfillment')
    expect(fulfillmentHistory).toHaveLength(2)
    expect(fulfillmentHistory[0]).toMatchObject({ from: 'unfulfilled', to: 'packing', context: { warehouse: 'us-east' } })
    expect(fulfillmentHistory[1]).toMatchObject({ from: 'packing', to: 'dispatched' })
    expect(reloaded.stateHistory('status')).toEqual([])
  })

  test('lets only one of two conflicting transitions through', async () => {
    const created = await SmOrder.create({ total: 500 })
    const [paying, cancelling] = [await SmOrder.find(created.id), await SmOrder.find(created.id)]

    await cancelling.transitionTo('cancelled')
    const error = await paying.transitionTo('paid').catch((err: unknown) => err)
    expect(error).toBeInstanceOf(InvalidTransitionError)
    expect((error as InvalidTransitionError).reason).toContain('has left that state')
    expect(paying.status).toBe('pending')

    const stored = await SmOrder.find(created.id)
    expect([stored.status, stored.paid_at]).toEqual(['cancelled', null])
    expect(hookLog).not.toContain('after:status:pending->paid')
  })

  test('puts the stored state back when the save fails', async () => {
    const order = await SmOrder.create({ total: 500 })
    order.no_such_column = 'x'
    await expect(order.transitionTo('paid')).rejects.toThrow()
    expect(order.status).toBe('pending')
    expect((await SmOrder.find(order.id)).status).toBe('pending')
  })

  test('omits history recording when trackHistory is false', async () => {
    const order = await SmNoHistory.create({ total: 10 })
    await order.transitionTo('paid')
    expect(order.status).toBe('paid')
    expect(order.stateHistory()).toEqual([])
  })
})

describe('standalone defineStateMachine', () => {
  test('works standalone on plain objects with guards, hooks, and history', async () => {
    const events: string[] = []
    const ticketMachine = defineStateMachine({
      field: 'stage',
      initial: 'open',
      transitions: {
        open: ['in_progress', 'closed'],
        in_progress: ['resolved', 'open'],
        resolved: ['closed'],
      },
      guards: {
        'in_progress->resolved': (ticket: { assignee?: string }) =>
          Boolean(ticket.assignee) || 'Assignee is required to resolve',
      },
      before: ({ from, to }) => { events.push(`before:${from}->${to}`) },
      after: ({ from, to }) => { events.push(`after:${from}->${to}`) },
    })

    const ticket = { id: 1, stage: 'open', assignee: '' }
    expect(ticketMachine.availableTransitions('open')).toEqual(['in_progress', 'closed'])
    expect(await ticketMachine.canTransition('open', 'in_progress', ticket)).toBe(true)

    await ticketMachine.transition(ticket, 'in_progress')
    expect(ticket.stage).toBe('in_progress')

    expect(await ticketMachine.canTransition('in_progress', 'resolved', ticket)).toBe(false)
    await expect(ticketMachine.transition(ticket, 'resolved')).rejects.toBeInstanceOf(InvalidTransitionError)

    ticket.assignee = 'alice'
    await ticketMachine.transition(ticket, 'resolved', { resolution: 'fixed' })
    expect(ticket.stage).toBe('resolved')
    expect(events).toEqual([
      'before:open->in_progress',
      'after:open->in_progress',
      'before:in_progress->resolved',
      'after:in_progress->resolved',
    ])
    expect(ticketMachine.history(ticket)).toHaveLength(2)
  })
})
