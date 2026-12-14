/**
 * What a new password must meet (stacksjs/stacks#3604): a minimum length, a
 * breach check that sends only the first five characters of the password's
 * SHA-1 hash, and a history of the account's latest passwords. Each follows
 * the compliance profile when config/auth.ts leaves it unset.
 *
 * The breach check runs against a range service on this machine, never the
 * real one. The paths that set a password are in password-policy-paths.test.ts.
 */

import { afterAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { breachedPassword, passwordProblem } from '../src/password-checks'
import { BREACHED_PASSWORDS_ENDPOINT, passwordPolicy } from '../src/password-policy'

const sha1 = (value: string): string => createHash('sha1').update(value).digest('hex').toUpperCase()

/** What the fake range service answers for a prefix, and every request it was sent. */
const ranges = new Map<string, string>()
const received: Array<{ method: string, path: string, padding: string | null, url: string, body: string }> = []
let answerWith: ((path: string) => Response | Promise<Response>) | null = null

const service = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    received.push({ method: request.method, path: url.pathname, padding: request.headers.get('add-padding'), url: request.url, body: await request.text() })
    if (answerWith)
      return await answerWith(url.pathname)
    return new Response(ranges.get(url.pathname.split('/').pop() ?? '') ?? '', { headers: { 'content-type': 'text/plain' } })
  },
})
afterAll(() => service.stop(true))

const RANGE = `http://127.0.0.1:${service.port}/range/`

/** Put `password` in the fake corpus, `count` times seen; a count of 0 is a padding line. */
function seen(password: string, count = 1): void {
  const digest = sha1(password)
  const prefix = digest.slice(0, 5)
  ranges.set(prefix, `${ranges.get(prefix) ?? ''}${digest.slice(5)}:${count}\r\n`)
}

const OFF = { minLength: 8, maxLength: 255, breached: false, history: 0 } as const

describe('the policy', () => {
  test('without a profile it is what the framework always asked: 8 to 255 characters, nothing else', () => {
    expect(passwordPolicy({}, false)).toEqual({ ...OFF })
    expect(passwordPolicy(undefined, false)).toEqual({ ...OFF })
    expect(passwordPolicy({ passwordPolicy: null }, false)).toEqual({ ...OFF })
  })

  test('a profile asks for 12 characters, the breach check and the last 5 passwords', () => {
    for (const profile of ['soc2', 'hipaa'] as const) {
      expect(passwordPolicy({}, profile)).toEqual({
        minLength: 12,
        maxLength: 255,
        breached: { endpoint: BREACHED_PASSWORDS_ENDPOINT, timeoutMs: 3000 },
        history: 5,
      })
    }
    expect(BREACHED_PASSWORDS_ENDPOINT).toBe('https://api.pwnedpasswords.com/range/')
  })

  test('what the app sets wins, under a profile too, one rule at a time', () => {
    expect(passwordPolicy({ passwordPolicy: { minLength: 16, breached: false, history: 0 } }, 'hipaa')).toEqual({ ...OFF, minLength: 16 })
    expect(passwordPolicy({ passwordPolicy: { history: 2 } }, 'soc2')).toEqual({
      minLength: 12,
      maxLength: 255,
      breached: { endpoint: BREACHED_PASSWORDS_ENDPOINT, timeoutMs: 3000 },
      history: 2,
    })
    expect(passwordPolicy({ passwordPolicy: { minLength: 10, breached: true, history: 24 } }, false)).toEqual({
      minLength: 10,
      maxLength: 255,
      breached: { endpoint: BREACHED_PASSWORDS_ENDPOINT, timeoutMs: 3000 },
      history: 24,
    })
  })

  test('the breach check can ask another range service, over HTTPS or on this machine', () => {
    expect(passwordPolicy({ passwordPolicy: { breached: { endpoint: 'https://passwords.example.com/range' } } }, false).breached)
      .toEqual({ endpoint: 'https://passwords.example.com/range/', timeoutMs: 3000 })
    expect(passwordPolicy({ passwordPolicy: { breached: { endpoint: RANGE, timeout: 500 } } }, false).breached)
      .toEqual({ endpoint: RANGE, timeoutMs: 500 })
    // An object with no endpoint is the default service with its own timeout.
    expect(passwordPolicy({ passwordPolicy: { breached: { timeout: 1500 } } }, false).breached)
      .toEqual({ endpoint: BREACHED_PASSWORDS_ENDPOINT, timeoutMs: 1500 })
  })

  test('a setting it cannot read throws, rather than asking less than the app meant', () => {
    const misread: unknown[] = [
      'strict',
      [],
      { minLength: 7 },
      { minLength: 256 },
      { minLength: '12' },
      { minLength: 12.5 },
      { history: -1 },
      { history: 25 },
      { history: 1.5 },
      { history: '5' },
      { breached: 'yes' },
      { breached: { endpoint: 'http://passwords.example.com/range/' } },
      { breached: { endpoint: 'not a url' } },
      { breached: { endpoint: 'https://passwords.example.com/range/?k=1' } },
      { breached: { timeout: 0 } },
      { breached: { timeout: 60_001 } },
      { breached: { endpoint: 'https://passwords.example.com/range/', retries: 2 } },
      { minLenght: 12 },
    ]
    for (const setting of misread)
      expect(() => passwordPolicy({ passwordPolicy: setting }, false), JSON.stringify(setting)).toThrow(/auth\.passwordPolicy/)
  })
})

describe('length', () => {
  const policy = { ...OFF, minLength: 12 }

  test('refuses fewer characters than the minimum, and says how many it needs', async () => {
    expect(await passwordProblem('eleven-char', policy)).toEqual({ rule: 'min-length', message: 'Password must be at least 12 characters.' })
    expect(await passwordProblem('twelve-chars', policy)).toBeNull()
    expect(await passwordProblem('', policy)).toEqual({ rule: 'min-length', message: 'Password must be at least 12 characters.' })
    expect(await passwordProblem(undefined, policy)).toEqual({ rule: 'min-length', message: 'Password must be at least 12 characters.' })
  })

  test('refuses more than 255 characters', async () => {
    expect(await passwordProblem('x'.repeat(256), policy)).toEqual({ rule: 'max-length', message: 'Password must be at most 255 characters.' })
    expect(await passwordProblem('x'.repeat(255), policy)).toBeNull()
  })

  test('counts characters as a person does, not UTF-16 units', async () => {
    // Twelve emoji are 24 UTF-16 units; eleven are still too few.
    expect(await passwordProblem('🔑'.repeat(11), policy)).toEqual({ rule: 'min-length', message: 'Password must be at least 12 characters.' })
    expect(await passwordProblem('🔑'.repeat(12), policy)).toBeNull()
  })

  test('refuses whitespace-only passwords even when they meet the minimum length', async () => {
    expect(await passwordProblem(' '.repeat(12), policy)).toEqual({
      rule: 'blank',
      message: 'Password cannot be blank or spaces only.',
    })
    expect(await passwordProblem('\t\n '.repeat(5), policy)).toEqual({
      rule: 'blank',
      message: 'Password cannot be blank or spaces only.',
    })
  })
})

describe('the breach check', () => {
  const policy = { ...OFF, breached: { endpoint: RANGE, timeoutMs: 2000 } }

  test('sends the first five characters of the SHA-1 hash, and nothing else about the password', async () => {
    received.length = 0
    seen('password1234', 3)
    expect(await passwordProblem('password1234', policy)).toEqual({
      rule: 'breached',
      message: 'This password has appeared in a data breach, so it is easy to guess. Choose a different one.',
    })
    expect(received).toHaveLength(1)
    const [request] = received
    const digest = sha1('password1234')
    expect(request!.method).toBe('GET')
    expect(request!.path).toBe(`/range/${digest.slice(0, 5)}`)
    expect(request!.body).toBe('')
    // Padding hides from anyone watching how many suffixes the answer held.
    expect(request!.padding).toBe('true')
    expect(request!.url).not.toContain('password1234')
    expect(request!.url.toUpperCase()).not.toContain(digest.slice(5, 12))
  })

  test('a password the service has not seen passes, and so does a padding line', async () => {
    seen('padding-only-entry', 0)
    expect(await passwordProblem('padding-only-entry', policy)).toBeNull()
    expect(await passwordProblem('a-password-nobody-has-used-yet', policy)).toBeNull()
    // Case does not matter in the answer.
    const digest = sha1('lower-case-answer')
    ranges.set(digest.slice(0, 5), `${digest.slice(5).toLowerCase()}:2\n`)
    expect((await passwordProblem('lower-case-answer', policy))?.rule).toBe('breached')
  })

  test('length is checked first, so a short password is never looked up', async () => {
    received.length = 0
    expect((await passwordProblem('short', policy))?.rule).toBe('min-length')
    expect(received).toHaveLength(0)
  })

  test('it says when the service cannot answer, and the caller is not refused for it', async () => {
    // Nothing listens on port 1.
    expect(await breachedPassword('password1234', { endpoint: 'http://127.0.0.1:1/range/', timeoutMs: 2000 })).toBeNull()
    expect(await passwordProblem('password1234', { ...OFF, breached: { endpoint: 'http://127.0.0.1:1/range/', timeoutMs: 2000 } })).toBeNull()
    try {
      answerWith = () => new Response('unavailable', { status: 503 })
      expect(await breachedPassword('password1234', policy.breached)).toBeNull()
      // A page in place of a range answer is not an answer.
      answerWith = () => new Response('<html><body>Sign in to the network</body></html>', { headers: { 'content-type': 'text/html' } })
      expect(await breachedPassword('password1234', policy.breached)).toBeNull()
      // Nor is a redirect somewhere else.
      answerWith = () => Response.redirect('http://127.0.0.1:1/elsewhere', 302)
      expect(await breachedPassword('password1234', policy.breached)).toBeNull()
      answerWith = async () => {
        await Bun.sleep(400)
        return new Response('')
      }
      const started = performance.now()
      expect(await breachedPassword('password1234', { endpoint: RANGE, timeoutMs: 100 })).toBeNull()
      expect(performance.now() - started).toBeLessThan(380)
    }
    finally {
      answerWith = null
    }
    expect(await breachedPassword('password1234', policy.breached)).toBe(true)
    expect(await breachedPassword('a-password-nobody-has-used-yet', policy.breached)).toBe(false)
  })
})
