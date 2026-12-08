import { afterEach, describe, expect, test } from 'bun:test'
import { isDebugErrorPageAllowed } from '../src/error-page'
import { createProblemDetailsResponse, Exceptions } from '../src/exceptions'

describe('error-handling security & async reportable hardening', () => {
  const origAppEnv = process.env.APP_ENV
  const origNodeEnv = process.env.NODE_ENV
  const origAppDebug = process.env.APP_DEBUG

  afterEach(() => {
    process.env.APP_ENV = origAppEnv
    process.env.NODE_ENV = origNodeEnv
    process.env.APP_DEBUG = origAppDebug
    Exceptions.reset()
  })

  test('isDebugErrorPageAllowed defaults to deny in staging, preview, production, and unset envs', () => {
    delete process.env.APP_DEBUG
    for (const env of ['production', 'prod', 'staging', 'preview', '']) {
      process.env.APP_ENV = env
      process.env.NODE_ENV = env
      expect(isDebugErrorPageAllowed()).toBe(false)
    }

    process.env.APP_ENV = 'development'
    expect(isDebugErrorPageAllowed()).toBe(true)

    process.env.APP_DEBUG = 'false'
    expect(isDebugErrorPageAllowed()).toBe(false)
    expect(isDebugErrorPageAllowed({ forceDebug: true })).toBe(true)
  })

  test('createProblemDetailsResponse and Exceptions.render redact 5xx details/message in non-debug envs', async () => {
    process.env.APP_ENV = 'staging'
    process.env.NODE_ENV = 'staging'
    delete process.env.APP_DEBUG

    const err = Object.assign(new Error('SQL syntax near password_hash'), {
      status: 500,
      details: { query: 'SELECT secret FROM users' },
    })

    const problemRes = createProblemDetailsResponse(err, new Request('https://app.test/api/x'), { includeDetail: false })
    const problemJson = await problemRes.json() as Record<string, unknown>
    expect(problemJson.detail).toBe('Internal Server Error')
    expect(problemJson.errors).toBeUndefined()

    const rendered = await Exceptions.render(err, new Request('https://app.test/api/x', { headers: { accept: 'application/json' } }))
    const renderedJson = await rendered!.json() as Record<string, unknown>
    expect(renderedJson.message).toBe('Internal Server Error')
    expect(renderedJson.errors).toBeUndefined()
  })

  test('Exceptions.reportAsync awaits async reportables and honors Promise<false> halting', async () => {
    const calls: string[] = []
    Exceptions.reportable(async () => {
      await Bun.sleep(5)
      calls.push('first')
      return false
    })
    Exceptions.reportable(() => {
      calls.push('second')
    })

    await Exceptions.reportAsync(new Error('boom'))
    expect(calls).toEqual(['first'])
  })
})
