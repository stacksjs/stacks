import { describe, expect, test } from 'bun:test'
import {
  clearShownFormFlash,
  flashableField,
  flashableInput,
  FORM_FLASH_COOKIE,
  FORM_FLASH_MAX_BYTES,
  openFormFlash,
  parseCookieHeader,
  sealFormFlash,
} from '../src'

describe('@stacksjs/config signed form-flash & cookie parser edge cases', () => {
  const SECRET = 'super-secret-app-key-for-testing-32b'

  test('flashableField and flashableInput never leak passwords, tokens, CVVs, API keys, or non-primitive values', () => {
    for (const secretField of [
      'password',
      'current_password',
      'passwordConfirmation',
      'apiKey',
      'api_key',
      'private_key',
      'card_number',
      'cvv',
      'cvc',
      'otp',
      '_token',
      'csrf_token',
      '',
    ]) {
      expect(flashableField(secretField)).toBe(false)
    }

    expect(flashableField('email')).toBe(true)
    expect(flashableField('display_name')).toBe(true)

    const filtered = flashableInput({
      email: 'alice@example.com',
      age: 30,
      tags: ['a', 'b'],
      password: 'do-not-flash',
      apiKey: 'sk_live_12345',
      avatar: new Blob(['bytes']),
      nested: { x: 1 },
    })
    expect(filtered).toEqual({ email: 'alice@example.com', age: '30', tags: ['a', 'b'] })
  })

  test('sealFormFlash caps cookie size within 3600 bytes and openFormFlash rejects tampered, wrong-path, expired, or wrong-key values', () => {
    const now = Date.now()
    const sealed = sealFormFlash({
      path: '/settings/profile/',
      errors: { email: ['Invalid email'] },
      old: {
        email: 'bad',
        bio: 'x'.repeat(5000), // oversized field gets dropped so cookie fits
      },
      notice: 'Saved',
      expires: now + 60_000,
    }, SECRET)

    expect(sealed).not.toBeNull()
    expect(sealed!.length).toBeLessThanOrEqual(FORM_FLASH_MAX_BYTES)

    // Matches with or without trailing slash
    const opened = openFormFlash(sealed, SECRET, '/settings/profile', now)
    expect(opened?.errors).toEqual({ email: ['Invalid email'] })
    expect(opened?.old.bio).toBeUndefined()
    expect(opened?.old.email).toBe('bad')

    // Wrong path, wrong key, expired, tampered signature, or missing key all fail closed
    expect(openFormFlash(sealed, SECRET, '/other-page', now)).toBeNull()
    expect(openFormFlash(sealed, 'different-key', '/settings/profile', now)).toBeNull()
    expect(openFormFlash(sealed, SECRET, '/settings/profile', now + 120_000)).toBeNull()
    expect(openFormFlash(`${sealed}X`, SECRET, '/settings/profile', now)).toBeNull()
    expect(sealFormFlash({ path: '/', errors: {}, old: {}, expires: now + 1000 }, '')).toBeNull()
  })

  test('clearShownFormFlash matches exact cookie name (not prefix substring) and ignores non-HTML/non-GET responses', () => {
    const sealed = sealFormFlash({
      path: '/login',
      errors: { email: ['Required'] },
      old: {},
      expires: Date.now() + 60_000,
    }, SECRET)!

    // Decoy cookie whose name ends with FORM_FLASH_COOKIE must NOT shadow the real cookie
    const req = new Request('https://app.example.com/login', {
      method: 'GET',
      headers: {
        cookie: `evil_${FORM_FLASH_COOKIE}=junk; ${FORM_FLASH_COOKIE}=${sealed}`,
      },
    })
    const htmlRes = new Response('<html></html>', { headers: { 'content-type': 'text/html' } })
    const cleared = clearShownFormFlash(req, htmlRes, SECRET)
    expect(cleared.headers.get('set-cookie')).toContain(`${FORM_FLASH_COOKIE}=;`)
    expect(cleared.headers.get('set-cookie')).toContain('Max-Age=0')
    expect(cleared.headers.get('set-cookie')).toContain('Secure')

    // Non-HTML response leaves the cookie intact
    const jsonRes = new Response('{}', { headers: { 'content-type': 'application/json' } })
    expect(clearShownFormFlash(req, jsonRes, SECRET).headers.get('set-cookie')).toBeNull()
  })

  test('parseCookieHeader safely handles malformed percent-encoding, equals in values, and prototype-named cookies', () => {
    const parsed = parseCookieHeader('a=1=2; bad=%E0%A4%A; __proto__=evil; constructor=bad')
    expect(parsed.a).toBe('1=2')
    expect(parsed.bad).toBe('%E0%A4%A')
    expect(({} as Record<string, unknown>).evil).toBeUndefined()
  })
})
