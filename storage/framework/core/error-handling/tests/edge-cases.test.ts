import { describe, expect, test } from 'bun:test'
import {
  createHttpErrorHandler,
  err,
  errorMiddleware,
  HttpError,
  isForeignKeyViolation,
  isNotNullViolation,
  isUniqueViolation,
  ok,
} from '../src'

describe('@stacksjs/error-handling adversarial edge cases', () => {
  test('HttpErrorHandler and errorMiddleware clamp out-of-range status codes to 500 instead of throwing RangeError', async () => {
    const prodHandler = createHttpErrorHandler({ isDevelopment: false })
    for (const badStatus of [0, -1, 99, 100, 199, 600, 999, 500.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = await prodHandler.handle(new Error('sensitive internal sql error'), badStatus)
      expect(res.status).toBe(500)
      const body = await res.text()
      expect(body).not.toContain('sensitive internal sql error')
    }

    const middleware = errorMiddleware({ isDevelopment: false })
    const malformed = Object.assign(new Error('boom'), { status: 999 })
    const res = await middleware(malformed, new Request('https://example.com/api'))
    expect(res.status).toBe(500)

    const validHttp = await middleware(new HttpError(422, 'Unprocessable'), new Request('https://example.com/api'))
    expect(validHttp.status).toBe(422)
  })

  test('SQL constraint detectors classify SQLite, MySQL, Postgres, and Bun Postgres SQLSTATEs without throwing on primitives', () => {
    for (const nonError of [null, undefined, '', 0, 42, true, {}]) {
      expect(isUniqueViolation(nonError)).toBe(false)
      expect(isNotNullViolation(nonError)).toBe(false)
      expect(isForeignKeyViolation(nonError)).toBe(false)
    }

    // Postgres node-postgres vs Bun SQL client
    expect(isUniqueViolation({ code: '23505' })).toBe(true)
    expect(isUniqueViolation({ code: 'ERR_POSTGRES_SERVER_ERROR', errno: '23505' })).toBe(true)
    expect(isUniqueViolation({ errno: 1062 })).toBe(true)
    expect(isUniqueViolation({ code: 'SQLITE_CONSTRAINT_UNIQUE' })).toBe(true)

    expect(isNotNullViolation({ code: '23502' })).toBe(true)
    expect(isNotNullViolation({ code: 'ERR_POSTGRES_SERVER_ERROR', errno: '23502' })).toBe(true)
    expect(isNotNullViolation({ errno: 1048 })).toBe(true)
    expect(isNotNullViolation({ errno: 1364 })).toBe(true)
    expect(isNotNullViolation({ code: 'SQLITE_CONSTRAINT_NOTNULL' })).toBe(true)

    expect(isForeignKeyViolation({ code: '23503' })).toBe(true)
    expect(isForeignKeyViolation({ code: '23001' })).toBe(true)
    expect(isForeignKeyViolation({ errno: 1451 })).toBe(true)
    expect(isForeignKeyViolation({ errno: 1452 })).toBe(true)
    expect(isForeignKeyViolation({ code: 'SQLITE_CONSTRAINT_FOREIGNKEY' })).toBe(true)
  })

  test('Result ok() and err() preserve narrowed types without coercion', () => {
    const success = ok({ id: 1 } as const)
    const failure = err('not_found' as const)
    expect(success.isOk).toBe(true)
    expect(success.isErr).toBe(false)
    expect(failure.isErr).toBe(true)
    expect(failure.isOk).toBe(false)
  })
})
