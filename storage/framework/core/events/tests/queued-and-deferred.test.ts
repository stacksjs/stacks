import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearInlineJobs,
  drainMemoryQueue,
  fake as fakeQueue,
  getMemoryQueue,
  resetMemoryQueues,
  restore as restoreQueue,
} from '@stacksjs/queue'
import { Context } from '@stacksjs/utils'
import {
  createEmitter,
  deferEvents,
  defineListener,
  discoverListeners,
  dispatch,
  dispatchAsync,
  Event,
  events,
  listen,
  off,
  registerAppListeners,
  registerListener,
  resetListenerRegistry,
  resetNameRegistries,
} from '../src'

describe('Events: Queued Listeners (ShouldQueue) & Event.defer()', () => {
  const savedEnv: Record<string, string | undefined> = {}
  const tempDirs: string[] = []

  beforeEach(() => {
    savedEnv.QUEUE_DRIVER = process.env.QUEUE_DRIVER
    savedEnv.APP_ENV = process.env.APP_ENV
    restoreQueue()
    resetMemoryQueues()
    clearInlineJobs()
    resetListenerRegistry()
    resetNameRegistries()
    Context.flush()
  })

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    restoreQueue()
    resetMemoryQueues()
    clearInlineJobs()
    resetListenerRegistry()
    resetNameRegistries()
    Context.flush()
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // ===========================================================================
  // 1. Queued Listeners (ShouldQueue)
  // ===========================================================================
  describe('Queued Listeners (shouldQueue: true)', () => {
    test('records queued listener on FakeQueue when queue.fake() is active', async () => {
      const fq = fakeQueue()
      let ranInline = false

      const listener = defineListener({
        name: 'SendWelcomeQueued',
        listensTo: 'user:registered',
        shouldQueue: true,
        queue: 'emails',
        delay: 30,
        tries: 4,
        backoff: [10, 60],
        async handle() {
          ranInline = true
        },
      })

      const unsub = registerListener(listener)
      try {
        await dispatchAsync('user:registered', { id: 1, email: 'ada@example.com' })

        expect(ranInline).toBe(false)
        fq.assertDispatched('SendWelcomeQueued', j =>
          j.queue === 'emails'
          && j.options.delay === 30
          && j.options.tries === 4
          && (j.data as any).event === 'user:registered'
          && (j.data as any).payload.email === 'ada@example.com',
        )
      }
      finally {
        unsub()
      }
    })

    test('respects shouldQueueWhen(payload) predicate (sync & async)', async () => {
      const fq = fakeQueue()

      const listener = defineListener({
        name: 'VipOnboardingListener',
        listensTo: 'user:registered',
        shouldQueue: true,
        queue: 'vip',
        shouldQueueWhen: async user => user.email.endsWith('@vip.io'),
        async handle() {},
      })

      const unsub = registerListener(listener)
      try {
        await dispatchAsync('user:registered', { email: 'regular@example.com' })
        fq.assertNotDispatched('VipOnboardingListener')

        await dispatchAsync('user:registered', { email: 'ceo@vip.io' })
        fq.assertDispatchedTimes('VipOnboardingListener', 1)
      }
      finally {
        unsub()
      }
    })

    test('enqueues on memory queue without blocking caller and propagates Context', async () => {
      process.env.QUEUE_DRIVER = 'memory'

      const received: Array<{ email: string, requestId: unknown, secret: unknown }> = []
      const listener = defineListener({
        name: 'AuditRegisteredListener',
        listensTo: 'user:registered',
        shouldQueue: true,
        queue: 'audit',
        async handle(user) {
          received.push({
            email: user.email,
            requestId: Context.get('requestId'),
            secret: Context.getHidden('authScope'),
          })
        },
      })

      const unsub = registerListener(listener)
      try {
        await Context.scope(async () => {
          Context.add('requestId', 'req-evt-99')
          Context.addHidden('authScope', 'admin:write')
          await dispatchAsync('user:registered', { email: 'grace@example.com' })
        })

        // Listener has NOT executed yet — it sits on the `audit` queue!
        expect(received).toHaveLength(0)
        expect(getMemoryQueue('audit').size('audit')).toBe(1)

        // Worker drains the queue outside request Context -> Context is hydrated!
        const processed = await drainMemoryQueue('audit')
        expect(processed).toBe(1)
        expect(received).toEqual([
          { email: 'grace@example.com', requestId: 'req-evt-99', secret: 'admin:write' },
        ])
      }
      finally {
        unsub()
      }
    })

    test('discoverListeners and registerAppListeners honor shouldQueue: true on disk files', async () => {
      process.env.QUEUE_DRIVER = 'memory'
      const fq = fakeQueue()

      const root = mkdtempSync(join(tmpdir(), 'stacks-events-queued-'))
      tempDirs.push(root)
      mkdirSync(join(root, 'app', 'Listeners'), { recursive: true })

      writeFileSync(
        join(root, 'app', 'Listeners', 'QueuedDiskListener.ts'),
        `
export default {
  name: 'QueuedDiskListener',
  listensTo: 'user:logged-in',
  shouldQueue: true,
  queue: 'analytics',
  tries: 5,
  async handle() {},
}
`,
      )

      const count = await discoverListeners({
        dir: join(root, 'app', 'Listeners'),
        log: { info: () => {}, warn: () => {}, error: () => {} },
      })
      expect(count).toBe(1)

      await dispatchAsync('user:logged-in', { id: 42, email: 'user@example.com' })
      fq.assertDispatched('QueuedDiskListener', j => j.queue === 'analytics' && j.options.tries === 5)

      // Clean up registered handler from global emitter
      events.removeAllListeners('user:logged-in')

      // Also verify app/Events.ts map wiring via registerAppListeners
      fq.reset()
      resetListenerRegistry()
      writeFileSync(
        join(root, 'app', 'Events.ts'),
        `export default { 'user:logged-out': ['QueuedMappedListener'] }\n`,
      )
      writeFileSync(
        join(root, 'app', 'Listeners', 'QueuedMappedListener.ts'),
        `
export default {
  name: 'QueuedMappedListener',
  shouldQueue: true,
  queue: 'cleanup',
  async handle() {},
}
`,
      )

      const mapped = await registerAppListeners({
        base: root,
        log: { info: () => {}, warn: () => {}, error: () => {} },
      })
      expect(mapped).toBeGreaterThanOrEqual(1)
      await dispatchAsync('user:logged-out', { id: 42 })
      fq.assertDispatched('QueuedMappedListener', j => j.queue === 'cleanup')

      events.removeAllListeners('user:logged-out')
      events.removeAllListeners('user:logged-in')
    })

    test('queued listener with afterCommit: true defers queueing until DB transaction commits', async () => {
      const { db, initializeDbConfig } = await import('@stacksjs/database/runtime')
      initializeDbConfig({
        app: { env: 'test' },
        database: { default: 'sqlite', connections: { sqlite: { database: ':memory:' } }, queryLogging: { enabled: false } },
      })
      process.env.QUEUE_DRIVER = 'memory'

      const seen: string[] = []
      const listener = defineListener({
        name: 'AfterCommitListener',
        listensTo: 'user:registered',
        shouldQueue: true,
        afterCommit: true,
        queue: 'tx-listeners',
        async handle(user) {
          seen.push(user.email)
        },
      })

      const unsub = registerListener(listener)
      try {
        // Rollback discards the queued listener dispatch
        await expect(
          db.transaction(async () => {
            await dispatchAsync('user:registered', { email: 'rolled-back@example.com' })
            expect(getMemoryQueue('tx-listeners').size('tx-listeners')).toBe(0)
            throw new Error('tx abort')
          }),
        ).rejects.toThrow('tx abort')
        expect(getMemoryQueue('tx-listeners').size('tx-listeners')).toBe(0)

        // Commit enqueues the listener after commit
        await db.transaction(async () => {
          await dispatchAsync('user:registered', { email: 'committed@example.com' })
          expect(getMemoryQueue('tx-listeners').size('tx-listeners')).toBe(0)
        })
        expect(getMemoryQueue('tx-listeners').size('tx-listeners')).toBe(1)

        await drainMemoryQueue('tx-listeners')
        expect(seen).toEqual(['committed@example.com'])
      }
      finally {
        unsub()
      }
    })
  })

  // ===========================================================================
  // 2. Event.defer(callback, events?) / deferEvents / events.defer
  // ===========================================================================
  describe('Event.defer() / deferEvents() / events.defer()', () => {
    test('buffers all events during callback and dispatches them in order after callback resolves', async () => {
      const order: string[] = []
      const h1 = (u: { email: string }) => { order.push(`registered:${u.email}`) }
      const h2 = (u: { email: string }) => { order.push(`logged-in:${u.email}`) }

      listen('user:registered', h1)
      listen('user:logged-in', h2)

      try {
        const result = await Event.defer(async () => {
          order.push('body:start')
          dispatch('user:registered', { email: 'a@example.com' })
          dispatch('user:logged-in', { id: 1, email: 'a@example.com' })
          order.push('body:end')
          // Neither event has fired yet!
          expect(order).toEqual(['body:start', 'body:end'])
          return 'done'
        })

        expect(result).toBe('done')
        expect(order).toEqual([
          'body:start',
          'body:end',
          'registered:a@example.com',
          'logged-in:a@example.com',
        ])
      }
      finally {
        off('user:registered', h1)
        off('user:logged-in', h2)
      }
    })

    test('discards buffered events if callback throws or rejects', async () => {
      const fired: string[] = []
      const handler = (u: { email: string }) => { fired.push(u.email) }
      listen('user:registered', handler)

      try {
        await expect(
          deferEvents(async () => {
            dispatch('user:registered', { email: 'never@example.com' })
            throw new Error('operation failed')
          }),
        ).rejects.toThrow('operation failed')

        expect(fired).toEqual([])
      }
      finally {
        off('user:registered', handler)
      }
    })

    test('selective eventsToDefer buffers only matching events while others fire immediately', async () => {
      const bus = createEmitter<{ 'a': number, 'b': number }>()
      const log: string[] = []

      bus.on('a', v => { log.push(`a:${v}`) })
      bus.on('b', v => { log.push(`b:${v}`) })

      await bus.defer(async () => {
        bus.emit('a', 1) // deferred
        bus.emit('b', 2) // immediate!
        log.push('mid')
        bus.emit('a', 3) // deferred
      }, ['a'])

      expect(log).toEqual(['b:2', 'mid', 'a:1', 'a:3'])
    })

    test('supports nested defer scopes via AsyncLocalStorage and isolates failures', async () => {
      const bus = createEmitter<{ 'step': string }>()
      const received: string[] = []
      bus.on('step', s => { received.push(s) })

      await events.defer(async () => {
        // Also verify global deferEvents nests cleanly with custom emitter
        await deferEvents(async () => {
          bus.emit('step', 'outer-1')

          // Inner scope that fails -> only inner events are discarded!
          await expect(
            deferEvents(async () => {
              bus.emit('step', 'inner-fail')
              throw new Error('inner boom')
            }),
          ).rejects.toThrow('inner boom')

          // Inner scope that succeeds -> promotes into outer scope until outer finishes!
          await deferEvents(async () => {
            bus.emit('step', 'inner-ok')
          })

          // Nothing flushed yet because outer scope is still active!
          expect(received).toEqual([])
          bus.emit('step', 'outer-2')
        })
      })

      expect(received).toEqual(['outer-1', 'inner-ok', 'outer-2'])
    })

    test('isolates concurrent async defer scopes', async () => {
      const bus = createEmitter<{ 'msg': string }>()
      const received: string[] = []
      bus.on('msg', m => { received.push(m) })

      const p1 = bus.defer(async () => {
        bus.emit('msg', 'p1-first')
        await new Promise(r => setTimeout(r, 25))
        bus.emit('msg', 'p1-second')
      })

      const p2 = bus.defer(async () => {
        bus.emit('msg', 'p2-only')
        throw new Error('p2 aborted')
      }).catch(() => {})

      await Promise.all([p1, p2])
      expect(received).toEqual(['p1-first', 'p1-second'])
    })
  })
})
