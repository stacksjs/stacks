import { afterEach, describe, expect, it } from 'bun:test'
import { events } from '@stacksjs/events'
import {
  assertEventDispatched,
  assertEventListening,
  assertEventNotDispatched,
  assertNothingDispatched,
  eventFake,
  eventFakeExcept,
  eventFakeFor,
  eventsAreFaked,
  getDispatchedEvents,
  hasDispatchedEvent,
  restoreEvents,
} from '../src/events'

afterEach(() => {
  restoreEvents()
  events.all.clear()
})

describe('eventFake', () => {
  it('records what was dispatched', () => {
    eventFake()
    events.emit('user:created' as never, { id: 1 } as never)

    expect(getDispatchedEvents('user:created')).toEqual([{ type: 'user:created', payload: { id: 1 } }])
  })

  it('stops the real listeners running', () => {
    let ran = 0
    events.on('user:created' as never, (() => { ran++ }) as never)

    eventFake()
    events.emit('user:created' as never, { id: 1 } as never)

    // Suppression is the point: asserting an event fired should not also run
    // everything that listens for it.
    expect(ran).toBe(0)
    expect(hasDispatchedEvent('user:created')).toBe(true)
  })

  it('puts the real listeners back', () => {
    let ran = 0
    events.on('user:created' as never, (() => { ran++ }) as never)

    eventFake()
    restoreEvents()
    events.emit('user:created' as never, { id: 1 } as never)

    expect(ran).toBe(1)
    expect(eventsAreFaked()).toBe(false)
  })

  it('is idempotent, so a second call does not lose the real listeners', () => {
    let ran = 0
    events.on('user:created' as never, (() => { ran++ }) as never)

    eventFake()
    // Without the guard this would snapshot the ALREADY-CLEARED map, and
    // restoring would put back nothing.
    eventFake()
    restoreEvents()
    events.emit('user:created' as never, { id: 1 } as never)

    expect(ran).toBe(1)
  })

  it('filters by type', () => {
    eventFake()
    events.emit('user:created' as never, { id: 1 } as never)
    events.emit('user:deleted' as never, { id: 2 } as never)

    expect(getDispatchedEvents('user:created')).toHaveLength(1)
    expect(getDispatchedEvents()).toHaveLength(2)
  })

  it('returns a copy, so a held result does not grow underneath the test', () => {
    eventFake()
    events.emit('user:created' as never, { id: 1 } as never)
    const first = getDispatchedEvents()
    events.emit('user:created' as never, { id: 2 } as never)

    expect(first).toHaveLength(1)
  })

  it('throws rather than returning [] when nothing is recording', () => {
    // An empty array here reads as "the event did not fire", which is the
    // wrong conclusion and an expensive one to debug.
    expect(() => getDispatchedEvents()).toThrow(/without eventFake\(\)/)
  })

  it('restores quietly when no fake is active', () => {
    expect(() => restoreEvents()).not.toThrow()
  })

  it('supports faking only specific events while letting others run', () => {
    let otherRan = 0
    let fakedRan = 0
    events.on('order:created' as never, (() => { fakedRan++ }) as never)
    events.on('audit:log' as never, (() => { otherRan++ }) as never)

    eventFake(['order:created'])
    events.emit('order:created' as never, { id: 1 } as never)
    events.emit('audit:log' as never, { msg: 'ok' } as never)

    expect(fakedRan).toBe(0)
    expect(otherRan).toBe(1)
    assertEventDispatched('order:created', 1)
    assertEventNotDispatched('audit:log')
  })

  it('eventFakeExcept lets excepted listeners run while suppressing all others', () => {
    let booted = 0
    let emailed = 0
    events.on('model:booted' as never, (() => { booted++ }) as never)
    events.on('user:registered' as never, (() => { emailed++ }) as never)

    eventFakeExcept(['model:booted'])
    events.emit('model:booted' as never, {} as never)
    events.emit('user:registered' as never, { id: 5 } as never)

    expect(booted).toBe(1)
    expect(emailed).toBe(0)
    assertEventDispatched('user:registered', payload => (payload as { id: number }).id === 5)
    assertEventNotDispatched('model:booted')
  })

  it('eventFakeFor scopes faking to sync and async callbacks and restores on completion or error', async () => {
    let calls = 0
    events.on('job:done' as never, (() => { calls++ }) as never)

    const syncResult = eventFakeFor(() => {
      events.emit('job:done' as never, { n: 1 } as never)
      assertEventDispatched('job:done', 1)
      return 'sync-ok'
    })
    expect(syncResult).toBe('sync-ok')
    expect(calls).toBe(0)
    expect(eventsAreFaked()).toBe(false)

    events.emit('job:done' as never, { n: 2 } as never)
    expect(calls).toBe(1)

    const asyncResult = await eventFakeFor(async () => {
      await Promise.resolve()
      events.emit('job:done' as never, { n: 3 } as never)
      assertEventDispatched('job:done', p => (p as { n: number }).n === 3)
      return 'async-ok'
    })
    expect(asyncResult).toBe('async-ok')
    expect(calls).toBe(1)
    expect(eventsAreFaked()).toBe(false)

    expect(() => eventFakeFor(() => {
      throw new Error('boom')
    })).toThrow('boom')
    expect(eventsAreFaked()).toBe(false)
  })

  it('provides assertEventDispatched, assertEventNotDispatched, assertNothingDispatched, and assertEventListening', () => {
    function sendWelcomeEmail(): void {}
    events.on('user:created' as never, sendWelcomeEmail as never)

    assertEventListening('user:created')
    assertEventListening('user:created', sendWelcomeEmail)
    assertEventListening('user:created', 'sendWelcomeEmail')
    expect(() => assertEventListening('unknown:event')).toThrow()
    expect(() => assertEventListening('user:created', 'missingListener')).toThrow()

    eventFake()
    // Listening checks still work against displaced handlers while faked
    assertEventListening('user:created', sendWelcomeEmail)
    assertNothingDispatched()

    events.emit('user:created' as never, { email: 'a@b.com' } as never)
    events.emit('user:created' as never, { email: 'c@d.com' } as never)

    assertEventDispatched('user:created')
    assertEventDispatched('user:created', 2)
    assertEventDispatched('user:created', payload => (payload as { email: string }).email === 'c@d.com')
    assertEventNotDispatched('user:deleted')
    assertEventNotDispatched('user:created', payload => (payload as { email: string }).email === 'nope@b.com')

    expect(() => assertEventDispatched('user:created', 1)).toThrow(/Expected event "user:created" to be dispatched 1 time/)
    expect(() => assertEventDispatched('user:deleted')).toThrow()
    expect(() => assertEventNotDispatched('user:created')).toThrow()
    expect(() => assertNothingDispatched()).toThrow(/user:created/)
  })
})
