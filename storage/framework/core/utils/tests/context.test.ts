import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { getLogContext, log, registerTransport, withLogContext } from '@stacksjs/logging'
import type { LogRecord } from '@stacksjs/logging'
import { Context } from '../src/context'

beforeEach(() => {
  Context.flush()
  Context.clearCallbacks()
})

afterEach(() => {
  Context.flush()
  Context.clearCallbacks()
})

describe('Context facade', () => {
  it('supports add, addIf, get, has, missing, forget, flush, isEmpty', () => {
    expect(Context.isEmpty()).toBe(true)
    expect(Context.missing('user_id')).toBe(true)

    Context.add('user_id', 42)
    Context.add({ role: 'admin', org: 'stacks' })
    Context.addIf('user_id', 99)
    Context.addIf('region', 'us-east-1')

    expect(Context.isEmpty()).toBe(false)
    expect(Context.has('user_id')).toBe(true)
    expect(Context.missing('user_id')).toBe(false)
    expect(Context.get('user_id')).toBe(42)
    expect(Context.get('region')).toBe('us-east-1')
    expect(Context.get('unknown', 'fallback')).toBe('fallback')
    expect(Context.get('unknown', () => 'computed')).toBe('computed')
    expect(Context.all()).toEqual({ user_id: 42, role: 'admin', org: 'stacks', region: 'us-east-1' })

    expect(Context.only(['user_id', 'org', 'missing'])).toEqual({ user_id: 42, org: 'stacks' })
    expect(Context.except(['role', 'region'])).toEqual({ user_id: 42, org: 'stacks' })

    expect(Context.pull('org')).toBe('stacks')
    expect(Context.has('org')).toBe(false)

    Context.forget(['role', 'region'])
    expect(Context.all()).toEqual({ user_id: 42 })

    Context.flush()
    expect(Context.isEmpty()).toBe(true)
    expect(Context.all()).toEqual({})
  })

  it('supports hidden context keys separately from visible keys', () => {
    Context.add('public_key', 'visible')
    Context.addHidden('secret_token', 'tok_123')
    Context.addHidden({ tenant_secret: 'abc' })
    Context.addHiddenIf('secret_token', 'should_not_overwrite')
    Context.addHiddenIf('api_key', 'key_456')

    expect(Context.has('secret_token')).toBe(false)
    expect(Context.hasHidden('secret_token')).toBe(true)
    expect(Context.missingHidden('secret_token')).toBe(false)
    expect(Context.missingHidden('nope')).toBe(true)
    expect(Context.getHidden('secret_token')).toBe('tok_123')
    expect(Context.getHidden('api_key')).toBe('key_456')
    expect(Context.getHidden('nope', 'def')).toBe('def')

    expect(Context.onlyHidden(['secret_token'])).toEqual({ secret_token: 'tok_123' })
    expect(Context.exceptHidden(['tenant_secret'])).toEqual({ secret_token: 'tok_123', api_key: 'key_456' })
    expect(Context.all()).toEqual({ public_key: 'visible' })
    expect(Context.allHidden()).toEqual({ secret_token: 'tok_123', tenant_secret: 'abc', api_key: 'key_456' })

    expect(Context.pullHidden('tenant_secret')).toBe('abc')
    expect(Context.hasHidden('tenant_secret')).toBe(false)

    Context.forgetHidden('api_key')
    expect(Context.allHidden()).toEqual({ secret_token: 'tok_123' })
  })

  it('supports push, pop, stackContains for both visible and hidden stacks', () => {
    Context.push('breadcrumbs', 'start')
    Context.push('breadcrumbs', 'auth', 'controller')

    expect(Context.get('breadcrumbs')).toEqual(['start', 'auth', 'controller'])
    expect(Context.stackContains('breadcrumbs', 'auth')).toBe(true)
    expect(Context.stackContains('breadcrumbs', 'missing')).toBe(false)
    expect(Context.stackContains('breadcrumbs', (v: unknown) => v === 'controller')).toBe(true)
    expect(Context.pop('breadcrumbs')).toBe('controller')
    expect(Context.get('breadcrumbs')).toEqual(['start', 'auth'])
    expect(Context.pop('nonexistent')).toBeUndefined()

    Context.pushHidden('audit', 1, 2)
    expect(Context.hiddenStackContains('audit', '2', false)).toBe(true)
    expect(Context.hiddenStackContains('audit', '2', true)).toBe(false)
    expect(Context.hiddenStackContains('audit', 2, true)).toBe(true)
    expect(Context.popHidden('audit')).toBe(2)

    Context.add('not_stack', 'scalar')
    expect(() => Context.push('not_stack', 'x')).toThrow(TypeError)
    expect(() => Context.pop('not_stack')).toThrow(TypeError)
  })

  it('supports conditional when() and unless()', () => {
    Context
      .when(true, ctx => ctx.add('a', 1), ctx => ctx.add('a', 2))
      .when(false, ctx => ctx.add('b', 1), ctx => ctx.add('b', 2))
      .unless(false, ctx => ctx.add('c', 3), ctx => ctx.add('c', 4))
      .unless(true, ctx => ctx.add('d', 3), ctx => ctx.add('d', 4))

    expect(Context.all()).toEqual({ a: 1, b: 2, c: 3, d: 4 })
  })

  it('isolates concurrent async scopes via AsyncLocalStorage', async () => {
    const [r1, r2] = await Promise.all([
      Context.scope(async () => {
        Context.add('request', 'A')
        Context.addHidden('secret', 'SA')
        await Bun.sleep(10)
        return { data: Context.all(), hidden: Context.allHidden() }
      }),
      Context.run(async () => {
        Context.add('request', 'B')
        Context.addHidden('secret', 'SB')
        await Bun.sleep(5)
        return { data: Context.all(), hidden: Context.allHidden() }
      }),
    ])

    expect(r1).toEqual({ data: { request: 'A' }, hidden: { secret: 'SA' } })
    expect(r2).toEqual({ data: { request: 'B' }, hidden: { secret: 'SB' } })
    expect(Context.isEmpty()).toBe(true)
  })

  it('dehydrates and hydrates with lifecycle hooks without mutating live context', () => {
    const events: string[] = []

    const unsubDehydrate = Context.dehydrating((ctx) => {
      events.push('dehydrating')
      ctx.add('serialized_at', 'snapshot')
    })
    const unsubHydrate = Context.hydrated((ctx) => {
      events.push('hydrated')
      ctx.add('restored', true)
    })

    Context.add('job_origin', 'web')
    Context.addHidden('token', 'xyz')
    Context.push('steps', 'one')

    const snapshot = Context.dehydrate()

    // Dehydrating hook mutated the clone, NOT the live context
    expect(Context.has('serialized_at')).toBe(false)
    expect(snapshot).toEqual({
      data: { job_origin: 'web', steps: ['one'], serialized_at: 'snapshot' },
      hidden: { token: 'xyz' },
    })

    // Restore into a fresh job scope
    Context.scope(() => {
      Context.hydrate(snapshot)
      expect(Context.all()).toEqual({
        job_origin: 'web',
        steps: ['one'],
        serialized_at: 'snapshot',
        restored: true,
      })
      expect(Context.allHidden()).toEqual({ token: 'xyz' })
    })

    expect(events).toEqual(['dehydrating', 'hydrated'])
    unsubDehydrate()
    unsubHydrate()
  })

  it('merges visible Context into @stacksjs/logging getLogContext() and transports, excluding hidden keys', async () => {
    const records: LogRecord[] = []
    const detach = registerTransport({
      name: 'context-test-sink',
      log(record) {
        records.push(record)
      },
    })

    try {
      await Context.scope(async () => {
        Context.add('user_id', 77)
        Context.add('tenant', 'acme')
        Context.addHidden('password', 'super-secret')

        const logCtx = getLogContext()
        expect(logCtx).toEqual({ user_id: 77, tenant: 'acme' })
        expect((logCtx as Record<string, unknown>).password).toBeUndefined()

        // Explicit withLogContext overrides overlapping keys cleanly
        withLogContext({ tenant: 'override', requestId: 'req_9' }, () => {
          expect(getLogContext()).toEqual({
            user_id: 77,
            tenant: 'override',
            requestId: 'req_9',
          })
        })

        await log.info('order processed')
      })

      const entry = records.find(r => r.message.includes('order processed'))
      expect(entry).toBeDefined()
      expect(entry?.context).toEqual({ user_id: 77, tenant: 'acme' })
      expect((entry?.context as Record<string, unknown>)?.password).toBeUndefined()
    }
    finally {
      detach()
    }
  })
})
