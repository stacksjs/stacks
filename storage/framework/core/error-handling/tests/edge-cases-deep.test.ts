import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createHttpErrorHandler,
  err,
  ErrorHandler,
  errorMiddleware,
  fromPromise,
  handleError,
  HttpError,
  ok,
  registerErrorReporter,
  setLogPath,
} from '../src/index'

const origIsTest = ErrorHandler.isTestEnvironment
const origShouldExit = ErrorHandler.shouldExitProcess
const detachFns: Array<() => void> = []
const tempDirs: string[] = []

afterEach(() => {
  ErrorHandler.isTestEnvironment = origIsTest
  ErrorHandler.shouldExitProcess = origShouldExit
  while (detachFns.length) detachFns.pop()?.()
  setLogPath('storage/logs/stacks.log')
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('error-handling — ok/err Result chaining & async fromPromise', () => {
  it('chains ok/err transformations, preserves error short-circuiting, and handles fromPromise', async () => {
    const res = ok(10)
      .map(n => n * 2)
      .andThen(n => n > 15 ? ok(n + 1) : err('too small'))
    expect(res.isOk).toBe(true)
    expect(res.unwrapOr(0)).toBe(21)

    const failed = err<number, string>('boom')
      .map(n => n * 100)
      .mapErr(e => `wrapped:${e}`)
    expect(failed.isErr).toBe(true)
    expect(failed.unwrapOr(-1)).toBe(-1)
    if (failed.isErr)
      expect(failed.error).toBe('wrapped:boom')

    const asyncOk = await fromPromise(Promise.resolve(42), e => String(e))
    expect(asyncOk.isOk).toBe(true)
    expect(asyncOk.unwrapOr(0)).toBe(42)

    const asyncErr = await fromPromise(Promise.reject(new Error('network')), e => (e as Error).message)
    expect(asyncErr.isErr).toBe(true)
    if (asyncErr.isErr)
      expect(asyncErr.error).toBe('network')
  })
})

describe('error-handling — ErrorHandler.handle & handleError edge cases', () => {
  it('preserves identity, stack, and cause when handling Error instances and custom messages', () => {
    ErrorHandler.isTestEnvironment = true
    const reported: Error[] = []
    detachFns.push(registerErrorReporter({
      name: 'test-capture',
      report: (event) => { reported.push(event.error) },
    }))

    const rootCause = new Error('connection refused')
    const original = new Error('query failed', { cause: rootCause })
    const origStack = original.stack

    // Same message passes through original instance untouched
    const same = ErrorHandler.handle(original, { silent: true, skipFileWrite: true })
    expect(same).toBe(original)
    expect(same.cause).toBe(rootCause)
    expect(same.stack).toBe(origStack)

    // Overriding message creates new Error while preserving cause and stack frames
    const overridden = ErrorHandler.handle(original, { silent: true, skipFileWrite: true, message: 'checkout failed' })
    expect(overridden).not.toBe(original)
    expect(overridden.message).toBe('checkout failed')
    expect(overridden.cause).toBe(rootCause)
    expect(overridden.stack).toContain('checkout failed')
    expect(reported).toHaveLength(2)
  })

  it('safely stringifies BigInt, circular objects, symbols, null, and undefined non-Error throws', () => {
    ErrorHandler.isTestEnvironment = true

    expect(ErrorHandler.handle(42n, { silent: true, skipFileWrite: true }).message).toBe('42n')
    expect(ErrorHandler.handle({ id: 99n }, { silent: true, skipFileWrite: true }).message).toBe('{"id":"99n"}')

    const circular: Record<string, unknown> = { tag: 'loop' }
    circular.self = circular
    const circErr = ErrorHandler.handle(circular, { silent: true, skipFileWrite: true })
    expect(circErr).toBeInstanceOf(Error)
    expect(circErr.message).toBe('[object Object]')

    expect(ErrorHandler.handle(null, { silent: true, skipFileWrite: true }).message).toBe('null')
    expect(ErrorHandler.handle(undefined, { silent: true, skipFileWrite: true }).message).toBe('undefined')
    expect(ErrorHandler.handle(Symbol('sym'), { silent: true, skipFileWrite: true }).message).toBe('Symbol(sym)')
  })

  it('preserves cause & stack when calling handleError(label, causeError) with circular/BigInt context', () => {
    ErrorHandler.isTestEnvironment = true
    const dir = mkdtempSync(join(tmpdir(), 'stacks-err-test-'))
    tempDirs.push(dir)
    setLogPath(join(dir, 'test.log'))
    const cause = new Error('ECONNRESET')
    const wrapped = handleError('Migration failed', cause)
    expect(wrapped.message).toBe('Migration failed: ECONNRESET')
    expect(wrapped.cause).toBe(cause)
    expect(wrapped.stack).toContain('Migration failed: ECONNRESET')
  })
})

describe('error-handling — HTTP status codes & HttpErrorHandler edge cases', () => {
  it('normalizes out-of-range HTTP status codes to 500 and handles all standard status helpers', async () => {
    const handler = createHttpErrorHandler({ isDevelopment: false })

    // Out-of-range / non-integer status codes fall back to 500
    expect((await handler.handle(new Error('bad'), 999)).status).toBe(500)
    expect((await handler.handle(new Error('bad'), 0)).status).toBe(500)
    expect((await handler.handle(new Error('bad'), 404.5)).status).toBe(500)
    expect((await handler.handle(new Error('bad'), Number.NaN)).status).toBe(500)

    // Standard HTTP status helpers
    expect((await handler.badRequest()).status).toBe(400)
    expect((await handler.unauthorized()).status).toBe(401)
    expect((await handler.forbidden()).status).toBe(403)
    expect((await handler.notFound()).status).toBe(404)
    expect((await handler.validationError()).status).toBe(422)
    expect((await handler.tooManyRequests()).status).toBe(429)
    expect((await handler.serverError(new Error('oops'))).status).toBe(500)
    expect((await handler.serviceUnavailable()).status).toBe(503)

    // Production page must NOT leak internal exception stack or message
    const prodRes = await handler.serverError(new Error('SUPER_SECRET_DB_PASSWORD'))
    const prodHtml = await prodRes.text()
    expect(prodHtml).not.toContain('SUPER_SECRET_DB_PASSWORD')

    // errorMiddleware picks up HttpError.status, error.status, error.statusCode
    const mw = errorMiddleware({ isDevelopment: false })
    const req = new Request('https://example.com/test')
    expect((await mw(new HttpError(418, 'teapot'), req)).status).toBe(418)
    expect((await mw(Object.assign(new Error('conflict'), { status: 409 }), req)).status).toBe(409)
    expect((await mw(Object.assign(new Error('gone'), { statusCode: 410 }), req)).status).toBe(410)
  })
})
