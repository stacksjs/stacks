import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ALL_A11Y_RULES,
  assertMatchesOpenApi,
  assertMatchesSnapshot,
  auditDomAccessibilityScript,
  auditHtmlAccessibility,
  createSeededRandom,
  Faults,
  formatA11yViolations,
  normalizeSnapshot,
  validateAgainstOpenApiSchema,
} from '../src/index'
import type { OpenApiSpecLike } from '../src/index'

const tempDirs: string[] = []
const originalFetch = globalThis.fetch

afterEach(() => {
  Faults.restore()
  globalThis.fetch = originalFetch
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('testing — a11y HTML audit edge cases', () => {
  it('checks all 9 WCAG rules, respects aria-hidden/presentation/excluded inputs, level A vs AA, and ignoreRules', () => {
    const cleanDoc = `<!doctype html>
      <html lang="en">
        <head><title>Dashboard</title></head>
        <body>
          <main>
            <h1>Welcome</h1>
            <h2>Section</h2>
            <img src="hero.png" alt="Hero banner">
            <img src="decor.png" role="presentation">
            <img src="hidden.png" aria-hidden="true">
            <label for="email">Email</label>
            <input id="email" type="email">
            <input type="hidden" name="csrf" value="abc">
            <button aria-label="Close"><svg><title>X</title></svg></button>
            <a href="/docs"><img src="icon.png" alt="Docs"></a>
          </main>
        </body>
      </html>`

    const clean = auditHtmlAccessibility(cleanDoc)
    expect(clean.passed).toBe(true)
    expect(clean.violations).toEqual([])
    expect(clean.checkedRules).toEqual([...ALL_A11Y_RULES])
    expect(formatA11yViolations([])).toBe('No accessibility violations found.')

    // Broken document triggering multiple A and AA violations
    const brokenDoc = `<html><head><title>   </title></head><body>
      <h1>Title</h1><h3>Skipped h2</h3>
      <img src="no-alt.png">
      <input id="dup" type="text">
      <div id="dup"></div>
      <button></button>
      <a href="/nowhere">   </a>
    </body></html>`

    const aaResult = auditHtmlAccessibility(brokenDoc)
    expect(aaResult.passed).toBe(false)
    const rules = new Set(aaResult.violations.map(v => v.rule))
    expect(rules.has('html-has-lang')).toBe(true)
    expect(rules.has('document-title')).toBe(true)
    expect(rules.has('landmark-main')).toBe(true)
    expect(rules.has('heading-order')).toBe(true)
    expect(rules.has('img-alt')).toBe(true)
    expect(rules.has('label')).toBe(true)
    expect(rules.has('duplicate-id')).toBe(true)
    expect(rules.has('button-name')).toBe(true)
    expect(rules.has('link-name')).toBe(true)
    expect(formatA11yViolations(aaResult.violations)).toContain('Found 9 accessibility violations')

    // Level 'A' skips AA-only rules (landmark-main, heading-order)
    const levelA = auditHtmlAccessibility(brokenDoc, { level: 'A', ignoreRules: ['img-alt'] })
    expect(levelA.checkedRules).not.toContain('landmark-main')
    expect(levelA.checkedRules).not.toContain('heading-order')
    expect(levelA.checkedRules).not.toContain('img-alt')

    // Component fragment (no <html>/<head>/<body>) skips document-level rules
    const fragment = auditHtmlAccessibility('<button>Save</button>')
    expect(fragment.passed).toBe(true)

    // Generated DOM script is a valid standalone IIFE string
    expect(auditDomAccessibilityScript({ level: 'A' })).toContain('evaluateDocumentAccessibility')
  })
})

describe('testing — Faults deterministic injection, times budget, latency & cleanup', () => {
  it('produces reproducible sequences with createSeededRandom, enforces times budget, errorRate bounds, and restores cleanly', async () => {
    const r1 = createSeededRandom(12345)
    const r2 = createSeededRandom(12345)
    expect([r1(), r1(), r1()]).toEqual([r2(), r2(), r2()])

    expect(() => Faults.inject({ errorRate: -0.1 })).toThrow(RangeError)
    expect(() => Faults.inject({ errorRate: 1.1 })).toThrow(RangeError)
    expect(() => Faults.inject({ errorRate: Number.NaN })).toThrow(RangeError)

    const baseFetch = (async () => new Response('ok', { status: 200 })) as unknown as typeof fetch
    const wrapped = Faults.wrapFetch(baseFetch)

    // Synthetic HTTP 503 with times=2 -> 3rd call succeeds
    const handle = Faults.inject({
      id: 'flaky-api',
      match: /\/orders/,
      status: 503,
      body: { retry: true },
      times: 2,
    })

    const res1 = await wrapped('https://api.example.com/orders')
    const res2 = await wrapped('https://api.example.com/orders')
    const res3 = await wrapped('https://api.example.com/orders')
    expect(res1.status).toBe(503)
    expect(await res1.json()).toEqual({ retry: true })
    expect(res2.status).toBe(503)
    expect(res3.status).toBe(200)
    expect(handle.hits()).toBe(2)
    expect(handle.failures()).toBe(2)
    expect(Faults.list()[0]?.remaining).toBe(0)

    // Non-HTTP boundary via maybeFail with deterministic latency + custom error factory
    Faults.inject({
      id: 'db-err',
      target: 'db',
      match: 'users',
      latencyMs: 5,
      error: ctx => new Error(`db fail attempt ${ctx.attempt}`),
    })
    await expect(Faults.maybeFail('db', { operation: 'query users' })).rejects.toThrow('db fail attempt 1')
    // Non-matching target passes
    await expect(Faults.maybeFail('cache', { key: 'users' })).resolves.toBeUndefined()

    // installOnGlobalFetch + restore returns original fetch and clears rules
    const uninstall = Faults.installOnGlobalFetch({ autoRestore: false })
    expect(globalThis.fetch).not.toBe(originalFetch)
    uninstall()
    expect(globalThis.fetch).toBe(originalFetch)
    expect(Faults.list()).toEqual([])
  })
})

describe('testing — openapi-assertions ($ref cycles/chains, OpenAPI 3.1 type arrays & siblings)', () => {
  it('detects direct and mutual $ref cycles, resolves chained $refs, and supports OpenAPI 3.1 type arrays + sibling keywords', () => {
    const spec: OpenApiSpecLike = {
      openapi: '3.1.0',
      components: {
        schemas: {
          CycleA: { $ref: '#/components/schemas/CycleB' },
          CycleB: { $ref: '#/components/schemas/CycleA' },
          UserId: { type: 'integer', minimum: 1 },
          UserIdAlias: { $ref: '#/components/schemas/UserId' },
          Node: {
            type: 'object',
            required: ['label'],
            properties: {
              label: { type: ['string', 'null'], minLength: 2 },
              next: { $ref: '#/components/schemas/Node', nullable: true },
            },
          },
          Profile: {
            type: 'object',
            required: ['id', 'bio'],
            additionalProperties: false,
            properties: {
              id: { $ref: '#/components/schemas/UserIdAlias' },
              bio: { type: ['string', 'null'], maxLength: 50 },
              score: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 100 },
              choice: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
            },
          },
        },
      },
      paths: {
        '/users/{id}': {
          get: {
            responses: {
              200: {
                content: {
                  'application/json': {
                    schema: { $ref: '#/components/schemas/Profile' },
                  },
                },
              },
            },
          },
        },
      },
    }

    // Mutual $ref cycle terminates cleanly without stack overflow
    expect(validateAgainstOpenApiSchema({ anything: true }, { $ref: '#/components/schemas/CycleA' }, spec).valid).toBe(true)

    // Chained $ref (Profile.id -> UserIdAlias -> UserId) enforces integer minimum: 1
    expect(validateAgainstOpenApiSchema({ id: 0, bio: null }, { $ref: '#/components/schemas/Profile' }, spec).valid).toBe(false)
    expect(validateAgainstOpenApiSchema({ id: 5, bio: null, score: 50, choice: 'ok' }, { $ref: '#/components/schemas/Profile' }, spec).valid).toBe(true)

    // OpenAPI 3.1 type: ['string', 'null'] accepts null without failing minLength, rejects 1-char string
    expect(validateAgainstOpenApiSchema({ label: null, next: null }, { $ref: '#/components/schemas/Node' }, spec).valid).toBe(true)
    expect(validateAgainstOpenApiSchema({ label: 'a' }, { $ref: '#/components/schemas/Node' }, spec).valid).toBe(false)

    // OpenAPI 3.1 sibling keywords alongside $ref (override maxLength on ref)
    const withSibling = validateAgainstOpenApiSchema('too long string', {
      $ref: '#/components/schemas/UserId',
      type: 'string',
      maxLength: 3,
    }, spec)
    expect(withSibling.valid).toBe(false)

    // Unresolved $ref reports error
    expect(validateAgainstOpenApiSchema({}, { $ref: '#/components/schemas/Missing' }, spec).valid).toBe(false)

    // assertMatchesOpenApi template matching, query stripping, charset stripping, and failure modes
    expect(() => assertMatchesOpenApi(spec, {
      method: 'GET',
      path: '/users/42?expand=true',
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: { id: 42, bio: 'Engineer' },
    })).not.toThrow()

    expect(() => assertMatchesOpenApi(spec, {
      method: 'DELETE',
      path: '/users/42',
      status: 200,
    })).toThrow(/method DELETE is not declared/)

    expect(() => assertMatchesOpenApi(spec, {
      method: 'GET',
      path: '/users/42',
      status: 200,
      body: { id: 42, bio: 'ok', extraProp: true },
    })).toThrow(/Unexpected additional property/)
  })
})

describe('testing — snapshots normalization & file persistence edge cases', () => {
  it('normalizes UUIDs, ISO dates, Date objects, BigInt, Map/Set, Error, circular refs, redacted keys, and sorted keys', () => {
    const cyclic: Record<string, unknown> = {
      z: 1,
      a: '550e8400-e29b-41d4-a716-446655440000',
      createdAt: new Date('2026-05-01T12:00:00.000Z'),
      logged: 'at 2026-05-01T12:00:00Z',
      secretToken: 'shh',
      userId: 99,
      big: 12345n,
      set: new Set([1, 2]),
      map: new Map([['b', 2], ['a', 1]]),
      err: new Error('fail 550e8400-e29b-41d4-a716-446655440000'),
      dropped: undefined,
    }
    cyclic.self = cyclic

    const norm = normalizeSnapshot(cyclic, {
      redactKeys: [/token/i],
      maskIds: true,
    }) as Record<string, unknown>

    expect(Object.keys(norm)).toEqual(['a', 'big', 'createdAt', 'err', 'logged', 'map', 'secretToken', 'self', 'set', 'userId', 'z'])
    expect(norm.a).toBe('<UUID>')
    expect(norm.createdAt).toBe('<ISO_DATE>')
    expect(norm.logged).toBe('at <ISO_DATE>')
    expect(norm.secretToken).toBe('<REDACTED>')
    expect(norm.userId).toBe('<ID>')
    expect(norm.big).toBe('12345')
    expect(norm.self).toBe('<CIRCULAR>')
    expect(norm.set).toEqual([1, 2])
    expect(norm.map).toEqual({ a: 1, b: 2 })
    expect(norm.err).toEqual({ message: 'fail <UUID>', name: 'Error' })
  })

  it('writes, matches, detects diffs, updates, and sanitizes traversal in assertMatchesSnapshot', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-snap-test-'))
    tempDirs.push(dir)

    // First run writes snapshot
    assertMatchesSnapshot({ b: 2, a: 1, ts: '2026-01-01T00:00:00Z' }, '../nested/my snap', { snapshotDir: dir })
    // Second run matches even with different key order & timestamp
    assertMatchesSnapshot({ ts: '2027-02-02T00:00:00Z', a: 1, b: 2 }, '../nested/my snap', { snapshotDir: dir })
    // Different value throws formatted diff
    expect(() => assertMatchesSnapshot({ a: 1, b: 999 }, '../nested/my snap', { snapshotDir: dir })).toThrow(/Snapshot mismatch/)
    // update: true overwrites cleanly
    assertMatchesSnapshot({ a: 1, b: 999 }, '../nested/my snap', { snapshotDir: dir, update: true })
    assertMatchesSnapshot({ a: 1, b: 999 }, '../nested/my snap', { snapshotDir: dir })
    // Empty snapshot name throws
    expect(() => assertMatchesSnapshot({}, '   ', { snapshotDir: dir })).toThrow(/non-empty/)
  })
})
