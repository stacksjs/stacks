import { afterEach, describe, expect, test } from 'bun:test'
import { dispatch, events } from '@stacksjs/events'
import {
  AssertableJson,
  assertEventDispatched,
  assertEventListening,
  assertEventNotDispatched,
  assertJsonMatchesStructure,
  assertMatchesOpenApi,
  assertNothingDispatched,
  containsJsonFragment,
  eventFake,
  eventFakeExcept,
  eventFakeFor,
  freezeTime,
  getDispatchedEvents,
  restoreEvents,
  travel,
  travelTo,
  useRealTime,
  validateAgainstOpenApiSchema,
} from '../src'
import type { OpenApiSpecLike } from '../src'

describe('@stacksjs/testing hardening edge cases', () => {
  afterEach(() => {
    restoreEvents()
    useRealTime()
  })

  test('OpenAPI validates nested recursive $ref nodes, RFC 6901 %2F/~1/~0 pointers, and malformed percent-encoding cleanly', () => {
    const spec: OpenApiSpecLike = {
      openapi: '3.1.0',
      components: {
        schemas: {
          Node: {
            type: 'object',
            required: ['label'],
            properties: {
              label: { type: 'string', minLength: 2 },
              next: { $ref: '#/components/schemas/Node', nullable: true },
            },
          },
          'v1/Item~Special': {
            type: 'object',
            required: ['code'],
            properties: { code: { type: 'integer' } },
          },
        },
      },
    }

    // Valid nested recursive tree passes
    expect(validateAgainstOpenApiSchema(
      { label: 'root', next: { label: 'child', next: null } },
      { $ref: '#/components/schemas/Node' },
      spec,
    ).valid).toBe(true)

    // Invalid deeply nested recursive node MUST fail (previously skipped due to shared visitedRefs!)
    const badNested = validateAgainstOpenApiSchema(
      { label: 'root', next: { label: 'x', next: null } },
      { $ref: '#/components/schemas/Node' },
      spec,
    )
    expect(badNested.valid).toBe(false)
    expect(badNested.errors[0]?.path).toBe('$.next.label')

    // Cyclic runtime JS object terminates via depth guard without stack overflow
    const cyclicVal: Record<string, unknown> = { label: 'loop' }
    cyclicVal.next = cyclicVal
    expect(() => validateAgainstOpenApiSchema(cyclicVal, { $ref: '#/components/schemas/Node' }, spec)).not.toThrow()

    // RFC 6901: %2F in schema name must be decoded AFTER splitting on '/'
    expect(validateAgainstOpenApiSchema(
      { code: 7 },
      { $ref: '#/components/schemas/v1%2FItem~0Special' },
      spec,
    ).valid).toBe(true)
    expect(validateAgainstOpenApiSchema(
      { code: 7 },
      { $ref: '#/components/schemas/v1~1Item~0Special' },
      spec,
    ).valid).toBe(true)

    // Malformed percent encoding returns unresolved error instead of throwing URIError
    const malformed = validateAgainstOpenApiSchema({}, { $ref: '#/components/schemas/100%ZZ' }, spec)
    expect(malformed.valid).toBe(false)
    expect(malformed.errors[0]?.message).toContain('Unresolved OpenAPI $ref')
  })

  test('OpenAPI composition (oneOf/anyOf/allOf), 3.0 vs 3.1 exclusive bounds, path specificity, 2XX/default status, and media wildcards', () => {
    // oneOf matching 2 schemas fails!
    const ambiguous = validateAgainstOpenApiSchema(10, {
      oneOf: [{ type: 'number', minimum: 0 }, { type: 'integer', maximum: 20 }],
    })
    expect(ambiguous.valid).toBe(false)
    expect(ambiguous.errors[0]?.message).toContain('matched 2 schemas')

    // OpenAPI 3.0 boolean exclusiveMinimum & 3.1 numeric exclusiveMaximum
    expect(validateAgainstOpenApiSchema(5, { type: 'number', minimum: 5, exclusiveMinimum: true }).valid).toBe(false)
    expect(validateAgainstOpenApiSchema(5.01, { type: 'number', minimum: 5, exclusiveMinimum: true }).valid).toBe(true)
    expect(validateAgainstOpenApiSchema(10, { type: 'number', exclusiveMaximum: 10 }).valid).toBe(false)

    // Literal path /users/me wins over /users/{id}; 2XX and application/* fallback work
    const spec: OpenApiSpecLike = {
      paths: {
        '/users/{id}': {
          get: {
            responses: {
              '2XX': {
                content: { 'application/*': { schema: { type: 'object', required: ['id'] } } },
              },
            },
          },
        },
        '/users/me': {
          get: {
            responses: {
              default: {
                content: { '*/*': { schema: { type: 'object', required: ['me'] } } },
              },
            },
          },
        },
      },
    }

    expect(() => assertMatchesOpenApi(spec, {
      method: 'GET',
      path: '/users/me',
      status: 200,
      contentType: 'application/vnd.custom+json',
      body: { me: true },
    })).not.toThrow()

    expect(() => assertMatchesOpenApi(spec, {
      method: 'GET',
      path: '/users/99/',
      status: 201,
      contentType: 'application/problem+json',
      body: { id: 99 },
    })).not.toThrow()
  })

  test('AssertableJson rejects non-finite numbers, enforces strict interacted(), supports dotted keys, first/each, and structure assertions', () => {
    // Infinity / -Infinity / NaN are not valid JSON numbers
    expect(() => AssertableJson.from({ n: Number.POSITIVE_INFINITY }).whereType('n', 'number')).toThrow()
    expect(() => AssertableJson.from({ n: Number.NEGATIVE_INFINITY }).whereType('n', 'double')).toThrow()
    expect(() => AssertableJson.from({ n: Number.NaN }).whereType('n', 'float')).toThrow()
    expect(() => AssertableJson.from({ n: 3.14 }).whereType('n', 'double').interacted()).not.toThrow()

    // Strict interacted() catches unasserted properties and array items
    expect(() => AssertableJson.from({ a: 1, b: 2 }).where('a', 1).interacted()).toThrow(/Unexpected properties.*\[b\]/)
    expect(() => AssertableJson.from({ a: 1, b: 2 }).where('a', 1).etc().interacted()).not.toThrow()

    // Literal dotted key vs nested dot path
    AssertableJson.from({ 'a.b': 42, nested: { x: 1 } })
      .where('a.b', 42)
      .where('nested.x', 1)
      .interacted()

    // first() on empty collections throws; each() asserts every child
    expect(() => AssertableJson.from([]).first(() => {})).toThrow(/empty array/)
    expect(() => AssertableJson.from({}).first(() => {})).toThrow(/empty object/)
    AssertableJson.from([{ id: 1 }, { id: 2 }]).each((item) => {
      item.whereType('id', 'integer')
    }).interacted()

    // Structure wildcard & deeply nested fragment check
    expect(() => assertJsonMatchesStructure({ items: 'not-array' }, { items: { '*': ['id'] } })).toThrow(/Expected JSON array/)
    expect(containsJsonFragment({ a: [{ b: { target: 'yes', extra: 1 } }] }, { target: 'yes' })).toBe(true)
    expect(containsJsonFragment({ a: [{ b: { target: 'no' } }] }, { target: 'yes' })).toBe(false)
  })

  test('eventFake, eventFakeExcept, and eventFakeFor isolate listeners and restore cleanly on sync/async throws', async () => {
    expect(() => getDispatchedEvents()).toThrow(/without eventFake/)

    let realCalls = 0
    const realListener = function testRealListener() { realCalls++ }
    events.on('user:logged-in', realListener)

    try {
      assertEventListening('user:logged-in', realListener)
      assertEventListening('user:logged-in', 'testRealListener')

      // eventFakeExcept lets 'user:logged-in' run while suppressing and recording others
      eventFakeExcept(['user:logged-in'])
      dispatch('user:logged-in', { id: 1, email: 'a@b.com' })
      dispatch('user:logged-out', { id: 1 })
      expect(realCalls).toBe(1)
      assertEventDispatched('user:logged-out', 1)
      assertEventNotDispatched('user:logged-in')
      assertEventListening('user:logged-in', realListener)

      // Scoped eventFakeFor restores outer fake state even when async callback rejects
      await expect(eventFakeFor(async () => {
        assertNothingDispatched()
        dispatch('user:logged-in', { id: 2, email: 'c@d.com' })
        assertEventDispatched('user:logged-in', 1)
        throw new Error('scoped-boom')
      })).rejects.toThrow('scoped-boom')

      // Outer fake state is intact!
      assertEventDispatched('user:logged-out', 1)
      assertEventNotDispatched('user:logged-in')
      expect(realCalls).toBe(1)

      restoreEvents()
      dispatch('user:logged-in', { id: 3, email: 'e@f.com' })
      expect(realCalls).toBe(2)
    }
    finally {
      restoreEvents()
      events.off('user:logged-in', realListener)
    }
  })

  test('time travel clamps month-end dates, rejects NaN/Infinity, and restores prior frozen clock after scoped throw/rejection', async () => {
    expect(() => travel(Number.NaN)).toThrow(TypeError)
    expect(() => travel(Number.POSITIVE_INFINITY)).toThrow(TypeError)
    expect(() => travelTo('not-a-real-date')).toThrow(TypeError)

    // Jan 31 + 1 month -> Feb 28 (2026 non-leap) and Feb 29 (2024 leap)
    freezeTime('2026-01-31T12:00:00.000Z')
    travel(1).month()
    expect(new Date().toISOString()).toBe('2026-02-28T12:00:00.000Z')

    freezeTime('2024-01-31T12:00:00.000Z')
    travel(1).month()
    expect(new Date().toISOString()).toBe('2024-02-29T12:00:00.000Z')

    // Nested scoped travelTo restores the outer frozen timestamp even when async callback rejects
    const outer = new Date('2026-06-15T00:00:00.000Z')
    freezeTime(outer)
    await expect(travelTo('2030-01-01T00:00:00.000Z', async () => {
      expect(new Date().getUTCFullYear()).toBe(2030)
      throw new Error('clock-boom')
    })).rejects.toThrow('clock-boom')
    expect(new Date().toISOString()).toBe(outer.toISOString())
  })
})
