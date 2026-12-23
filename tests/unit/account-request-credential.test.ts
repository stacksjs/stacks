import { expect, test } from 'bun:test'
import { authCookieName } from '@stacksjs/auth'
import { requestCredential } from '../../storage/framework/defaults/app/Actions/Account/account-request'

const credential = (headers: Record<string, string>) => requestCredential({ headers: new Headers(headers) } as any)

test('the credential behind an account page is the session cookie, then the sign-in cookie, then the bearer token', () => {
  const signIn = `${authCookieName()}=12%3Asecret`
  expect(credential({ cookie: `session_id=bs1_abc; ${signIn}`, authorization: 'Bearer t' })).toBe('bs1_abc')
  // A page signed in with an access token carries only this cookie. Without
  // it the sessions list marked no entry as the current browser.
  expect(credential({ cookie: signIn, authorization: 'Bearer t' })).toBe('12:secret')
  expect(credential({ authorization: 'Bearer t' })).toBe('t')
  expect(credential({})).toBe('')
})
