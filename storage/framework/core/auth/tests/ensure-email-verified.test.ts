import { describe, expect, test } from 'bun:test'

/**
 * `verified` refuses a signed-in person whose address is not verified with a
 * 403 a client can recognise (`details.code: 'email_not_verified'`) and the
 * route that sends a new link, rather than a sentence it has to match on.
 */

// The user arrives the way the `auth` middleware hands one on: stamped on the
// request. Mocking `@stacksjs/auth/middleware` instead left the real module
// answering with the fake for every later file in the same process, because
// restoring a mock by package specifier does not put the file's own bindings
// back.
let current: Record<string, unknown> | undefined

const { default: verified } = await import('../../../defaults/app/Middleware/EnsureEmailIsVerified')

async function refusal(): Promise<any> {
  const request = new Request('http://localhost/api/keys', { method: 'POST' }) as any
  if (current)
    request._authenticatedUser = current
  try {
    await verified.handle(request)
  }
  catch (error) {
    return error
  }
  return undefined
}

describe('the verified middleware', () => {
  test('lets a verified address through', async () => {
    current = { id: 1, email_verified_at: '2026-12-01 10:00:00' }
    expect(await refusal()).toBeUndefined()
  })

  test('refuses an unverified address with a code and the resend route', async () => {
    current = { id: 2, email_verified_at: null }
    const error = await refusal()
    expect(error.status).toBe(403)
    expect(error.details).toEqual({ code: 'email_not_verified', resend_url: '/email/verification-notification' })
  })

  test('refuses nobody signed in as unauthenticated', async () => {
    current = undefined
    expect((await refusal()).status).toBe(401)
  })
})
