import { spyOn } from 'bun:test'
import assert from 'node:assert/strict'
import type { EnhancedRequest } from '@stacksjs/bun-router'
import { enhanceRequest, runWithRequest } from '@stacksjs/router'

const root = `${import.meta.dir}/../../../../../..`
const middleware = (await import(`${root}/storage/framework/defaults/app/Middleware/Auth.ts`)).default
const auth = await import('@stacksjs/auth')
const { Auth } = await import('@stacksjs/auth/authentication')
const cookie = await import('@stacksjs/auth/cookie')
const sessions = await import('@stacksjs/auth/session-auth')
const tokens = await import('@stacksjs/auth/tokens')
const { SessionEndedError } = await import('@stacksjs/auth/session-policy')
const { db } = await import('@stacksjs/database')
assert.equal(Auth, auth.Auth)
assert.equal(cookie.authCookieName, auth.authCookieName)
assert.equal(sessions.sessionUser, auth.sessionUser)

const bearerUser = { id: 701, email: 'bearer@example.test' }
const cookieUser = { id: 702, email: 'cookie@example.test' }
const sessionUser = { id: 703, email: 'session@example.test' }
// Signed in is not enough: the middleware also reads whether a new password is due.
await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, password_change_required_at TEXT)').execute()
await db.unsafe('INSERT INTO users (id, email) VALUES (701, \'bearer@example.test\'), (702, \'cookie@example.test\'), (703, \'session@example.test\')').execute()
const accessToken = { id: 704, abilities: ['read'] }
const tokenSpy = spyOn(Auth, 'getUserFromToken').mockImplementation(async (token) =>
  (token === 'valid-bearer' ? bearerUser : token === 'valid-cookie' ? cookieUser : undefined) as Awaited<ReturnType<typeof Auth.getUserFromToken>>,
)
const accessSpy = spyOn(Auth, 'currentAccessToken').mockResolvedValue(accessToken as Awaited<ReturnType<typeof Auth.currentAccessToken>>)
const sessionSpy = spyOn(sessions, 'sessionUser').mockImplementation(async id =>
  (id === 'valid-session' ? sessionUser : undefined) as Awaited<ReturnType<typeof sessions.sessionUser>>,
)
// The one token here automatic logoff ended (stacksjs/stacks#3602).
const endSpy = spyOn(tokens, 'sessionEndOf').mockImplementation(async token => (token === 'idle-bearer' ? 'idle' : null))

try {
  const cookieName = cookie.authCookieName()
  for (const [headers, expected, hasToken] of [
    [{ authorization: 'Bearer valid-bearer', cookie: `${cookieName}=valid-cookie; session_id=valid-session` }, bearerUser, true],
    // The scheme is case-insensitive, as the CSRF check reads it.
    [{ authorization: 'bearer valid-bearer', cookie: `${cookieName}=valid-cookie` }, bearerUser, true],
    [{ authorization: 'BEARER valid-bearer' }, bearerUser, true],
    [{ cookie: `${cookieName}=valid-cookie; session_id=valid-session` }, cookieUser, true],
    [{ cookie: 'session_id=valid-session' }, sessionUser, false],
  ] as const) {
    const req = enhanceRequest(new Request('https://example.test/protected', { headers: headers as HeadersInit }) as EnhancedRequest)
    await runWithRequest(req, async () => {
      await middleware.handle(req)
      assert.equal(req._authenticatedUser, expected)
      assert.equal(await auth.Auth.user(), expected)
      assert.equal(req._currentAccessToken, hasToken ? accessToken : undefined)
    })
  }
  await db.unsafe('UPDATE users SET password_change_required_at = \'2026-01-01 00:00:00\' WHERE id = 701').execute()
  const marked = enhanceRequest(new Request('https://example.test/protected', { headers: { authorization: 'Bearer valid-bearer' } }) as EnhancedRequest)
  await runWithRequest(marked, async () => {
    await assert.rejects(async () => middleware.handle(marked), (error: { status?: number, details?: { passwordChangeRequired?: boolean } }) =>
      error.status === 403 && error.details?.passwordChangeRequired === true)
  })
  for (const headers of [
    {},
    { authorization: 'Bearer invalid', cookie: `${cookieName}=valid-cookie` },
    // A lowercase scheme used to carry no token, so the request authenticated
    // by its cookie - with CSRF already skipped for it as token-authenticated.
    { authorization: 'bearer invalid', cookie: `${cookieName}=valid-cookie` },
    { cookie: `${cookieName}=invalid; session_id=valid-session` },
    { cookie: 'session_id=invalid' },
  ]) {
    const req = enhanceRequest(new Request('https://example.test/protected', { headers: headers as HeadersInit }) as EnhancedRequest)
    await runWithRequest(req, async () => {
      await assert.rejects(async () => middleware.handle(req), (error: { status?: number }) => error.status === 401)
      assert.equal(req._authenticatedUser, undefined)
    })
  }
  // A token automatic logoff ended is refused saying why; the rest stay generic.
  const idleRequest = enhanceRequest(new Request('https://example.test/protected', { headers: { authorization: 'Bearer idle-bearer' } }) as EnhancedRequest)
  await runWithRequest(idleRequest, async () => {
    await assert.rejects(async () => middleware.handle(idleRequest), (error: unknown) =>
      error instanceof SessionEndedError && error.status === 401 && /without activity/.test(error.message)
      && JSON.stringify(error.details) === JSON.stringify({ sessionEnded: 'idle' }))
  })
  assert.deepEqual(endSpy.mock.calls.map(([token]) => token), ['invalid', 'invalid', 'invalid', 'idle-bearer'])
  assert.equal(tokenSpy.mock.calls.length, 9)
  assert.equal(sessionSpy.mock.calls.length, 2)
  console.log('PASS entrypoint identity, credential precedence, request state and refusals')
}
finally {
  tokenSpy.mockRestore()
  accessSpy.mockRestore()
  sessionSpy.mockRestore()
  endSpy.mockRestore()
}
