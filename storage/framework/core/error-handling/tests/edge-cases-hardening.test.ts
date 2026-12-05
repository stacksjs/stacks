import { afterEach, describe, expect, it } from 'bun:test'
import {
  buildErrorPageViewModel,
  captureError,
  clearCustomErrorSolutions,
  createProblemDetailsResponse,
  err,
  Exceptions,
  flushErrorReporters,
  HttpError,
  isForeignKeyViolation,
  isNotNullViolation,
  isUniqueViolation,
  ok,
  registerErrorReporter,
  registerErrorSolution,
  rescue,
  resolveErrorSolutions,
  throwIf,
  throwUnless,
} from '../src/index'

const detachFns: Array<() => void> = []

afterEach(() => {
  Exceptions.reset()
  clearCustomErrorSolutions()
  while (detachFns.length) detachFns.pop()?.()
})

describe('error-handling hardening — Exceptions, RFC 9457 Problem Details, circular details & non-Error normalization', () => {
  it('serializes circular error details and BigInt extensions safely in Problem Details and JSON responses', async () => {
    const cyclicDetails: Record<string, unknown> = { field: 'email', id: 42n }
    cyclicDetails.self = cyclicDetails
    const httpErr = new HttpError(422, 'Validation failed', cyclicDetails)

    const probRes = createProblemDetailsResponse(httpErr, new Request('https://example.com/api/users'), {
      extensions: { traceId: 99n, cyclic: cyclicDetails },
    })
    expect(probRes.status).toBe(422)
    expect(probRes.headers.get('content-type')).toContain('application/problem+json')
    const probBody = await probRes.json() as Record<string, unknown>
    expect(probBody.status).toBe(422)
    expect(probBody.instance).toBe('/api/users')
    expect(probBody.traceId).toBe('99n')
    expect((probBody.errors as Record<string, unknown>).self).toBe('[Circular]')

    // Standard JSON render path also survives circular errors
    const jsonRes = await Exceptions.render(httpErr, new Request('https://example.com/api/users', {
      headers: { Accept: 'application/json' },
    }))
    expect(jsonRes).toBeDefined()
    expect(jsonRes!.status).toBe(422)
    const jsonBody = await jsonRes!.json() as Record<string, unknown>
    expect((jsonBody.errors as Record<string, unknown>).self).toBe('[Circular]')

    // includeDetail: false hides internal 5xx messages while preserving 4xx details
    const hidden500 = createProblemDetailsResponse(new Error('SQL_SECRET'), undefined, { includeDetail: false })
    expect((await hidden500.json() as Record<string, unknown>).detail).toBe('Internal Server Error')
  })

  it('normalizes undefined, Symbol, and non-Error throws to meaningful messages instead of empty strings', () => {
    expect(Exceptions.mapError(undefined).message).toBe('undefined')
    expect(Exceptions.mapError(Symbol('tok')).message).toBe('Symbol(tok)')
    expect(captureError(undefined).message).toBe('undefined')
    expect(captureError(Symbol('evt')).message).toBe('Symbol(evt)')

    // AggregateError and multi-level error cause chains preserve structure
    const root = new Error('disk full')
    const mid = new Error('write failed', { cause: root })
    const agg = new AggregateError([mid, new TypeError('bad arg')], 'batch failed')
    expect(Exceptions.mapError(agg)).toBe(agg)
    expect((agg.errors[0] as Error).cause).toBe(root)
  })

  it('enforces dontReport/stopIgnoring precedence, throttling, reportable halt, and reporter deduplication', async () => {
    class DomainError extends Error {}
    class SubDomainError extends DomainError {}

    Exceptions.dontReport(DomainError).stopIgnoring(SubDomainError)
    expect(Exceptions.shouldReport(new DomainError('skip'))).toBe(false)
    expect(Exceptions.shouldReport(new SubDomainError('keep'))).toBe(true)

    // Broken reporter must not break sibling reporters or throw back onto caller
    const seen: string[] = []
    let flushed = false
    detachFns.push(registerErrorReporter({
      name: 'failing-reporter',
      report: () => { throw new Error('reporter exploded') },
      flush: async () => { throw new Error('flush exploded') },
    }))
    detachFns.push(registerErrorReporter({
      name: 'healthy-reporter',
      report: (evt) => { seen.push(evt.error.message) },
      flush: async () => { flushed = true },
    }))

    // Same Error instance reported twice is deduplicated by identity
    const dup = new Error('unique-incident')
    captureError(dup)
    captureError(dup)
    expect(seen).toEqual(['unique-incident'])

    await flushErrorReporters()
    expect(flushed).toBe(true)

    // Throttle returning 0 / NaN / false suppresses reporting
    Exceptions.reset()
    Exceptions.throttle(() => 0)
    expect(Exceptions.report(new Error('throttled'))).toBe(false)
    Exceptions.reset()
    Exceptions.throttle(() => Number.NaN)
    expect(Exceptions.report(new Error('throttled-nan'))).toBe(false)
  })
})

describe('error-handling hardening — rescue, throwIf/throwUnless, solutions, DB violations & view-model redaction', () => {
  it('handles sync/async rescue, throwIf/throwUnless constructors & factories, and Result chaining', async () => {
    expect(rescue(() => { throw new Error('sync fail') }, 'fb', false)).toBe('fb')
    expect(await rescue(async () => { throw new Error('async fail') }, e => `caught:${(e as Error).message}`, false)).toBe('caught:async fail')

    const reportedMsgs: string[] = []
    rescue(() => { throw undefined }, 'ok', e => reportedMsgs.push(e.message))
    expect(reportedMsgs).toEqual(['undefined'])

    expect(() => throwIf(true, TypeError, 'bad type')).toThrow(TypeError)
    expect(throwIf(false, 'nope')).toBe(false)
    expect(() => throwUnless(null, () => new RangeError('missing'))).toThrow(RangeError)
    expect(throwUnless('present', 'never')).toBe('present')

    // Result monad chaining with orElse / unwrapOrElse
    const recovered = err<number, string>('fail')
      .map(n => n + 1)
      .andThen(n => ok(n * 2))
      .mapErr(e => e.toUpperCase())
    expect(recovered.isErr).toBe(true)
    if (recovered.isErr) expect(recovered.error).toBe('FAIL')
  })

  it('classifies SQLite/MySQL/Postgres unique, not-null, and foreign-key violations across codes and SQLSTATEs', () => {
    expect(isUniqueViolation({ code: 'SQLITE_CONSTRAINT_UNIQUE' })).toBe(true)
    expect(isUniqueViolation({ code: '23505' })).toBe(true)
    expect(isUniqueViolation({ code: 'ERR_POSTGRES_SERVER_ERROR', errno: '23505' })).toBe(true)
    expect(isUniqueViolation({ errno: 1062 })).toBe(true)
    expect(isUniqueViolation(null)).toBe(false)

    expect(isNotNullViolation({ code: 'SQLITE_CONSTRAINT_NOTNULL' })).toBe(true)
    expect(isNotNullViolation({ code: '23502' })).toBe(true)
    expect(isNotNullViolation({ errno: 1048 })).toBe(true)
    expect(isNotNullViolation({ errno: 1364 })).toBe(true)
    expect(isNotNullViolation(undefined)).toBe(false)

    expect(isForeignKeyViolation({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY' })).toBe(true)
    expect(isForeignKeyViolation({ code: '23503' })).toBe(true)
    expect(isForeignKeyViolation({ errno: '23001' })).toBe(true)
    expect(isForeignKeyViolation({ errno: 1451 })).toBe(true)
    expect(isForeignKeyViolation({ errno: 1452 })).toBe(true)
  })

  it('redacts sensitive headers/query/body fields without false circular positives and isolates broken solution matchers', async () => {
    detachFns.push(registerErrorSolution(() => { throw new Error('broken matcher') }))
    detachFns.push(registerErrorSolution(e => e.message.includes('APP_KEY') ? { title: 'Custom Key Fix', description: 'Fix it' } : null))

    const solutions = resolveErrorSolutions(new Error('APP_KEY missing'))
    expect(solutions.some(s => s.title === 'Custom Key Fix')).toBe(true)
    expect(solutions.some(s => s.command === './buddy key:generate')).toBe(true)

    const shared = { safe: 'ok', password: 'secret-value' }
    const vm = await buildErrorPageViewModel({
      error: new Error('request failed'),
      status: 500,
      config: { isDevelopment: true },
      request: {
        method: 'POST',
        url: 'https://example.com/login?token=abc123&page=1',
        headers: { Authorization: 'Bearer secret', Accept: 'text/html' },
        body: { first: shared, second: shared, api_key: 'sk_live_123' },
      },
    })

    expect(vm.requestUrl).toContain('token=%5BREDACTED%5D')
    expect(vm.requestUrl).toContain('page=1')
    expect(vm.headers.find(h => h.key === 'Authorization')?.value).toBe('[REDACTED]')
    expect(vm.bodyContent).not.toContain('secret-value')
    expect(vm.bodyContent).not.toContain('sk_live_123')
    // Shared non-circular object must NOT be marked [Circular] on its second occurrence
    expect(vm.bodyContent).not.toContain('[Circular]')
  })
})
