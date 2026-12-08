import { afterEach, describe, expect, it } from 'bun:test'
import { runWithRequest } from '@stacksjs/router'
import { Auth } from '../src/authentication'
import { createGuard } from '../src/guards'
import {
  AuthorizationException,
  AuthorizationResponse,
  Gate,
} from '../src/gate'
import { BasePolicy } from '../src/policy'
import {
  clearRememberCookie,
  createRememberToken,
  hashRememberValidator,
  MemoryRememberTokenStore,
  parseRememberCookie,
  REMEMBER_COOKIE_NAME,
  revokeRememberTokens,
  verifyRememberCookie,
} from '../src/remember-me'

interface FakeUser {
  id: number
  email: string
  role: string
  password?: string
}

function makeRequest(headers: Record<string, string> = {}): any {
  const req = new Request('http://localhost/test', { headers }) as any
  req.cookie = (name: string) => {
    const cookieHeader = req.headers.get('cookie') || ''
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=')
      if (idx === -1) continue
      if (part.slice(0, idx).trim() === name)
        return decodeURIComponent(part.slice(idx + 1).trim())
    }
    return undefined
  }
  return req
}

afterEach(() => {
  Auth.resetGuards()
  Auth.clearState()
  Gate.flush()
})

// ============================================================================
// 1. MULTI-GUARD & onceUsingId
// ============================================================================

describe('Auth multi-guard support', () => {
  it('resolves built-in api and web guards and throws on unregistered guard', () => {
    const apiGuard = Auth.guard()
    expect(apiGuard.name).toBe('api')
    expect(Auth.guard('api').name).toBe('api')

    const webGuard = Auth.guard('web')
    expect(webGuard.name).toBe('web')
    expect(webGuard).not.toBe(apiGuard)

    expect(() => Auth.guard('nonexistent')).toThrow('Auth guard [nonexistent] is not defined.')
  })

  it('supports independent custom guards registered as instances or lazy factories', async () => {
    const webUsers: Record<number, FakeUser> = {
      1: { id: 1, email: 'alice@example.com', role: 'member', password: 'secret' },
    }
    const adminUsers: Record<number, FakeUser> = {
      99: { id: 99, email: 'root@example.com', role: 'superadmin', password: 'admin-secret' },
    }

    let factoryCalls = 0

    Auth.registerGuard('web', createGuard<FakeUser>('web', {
      provider: {
        retrieveById: id => webUsers[Number(id)] ?? null,
        retrieveByCredentials: c => Object.values(webUsers).find(u => u.email === c.email) ?? null,
        validateCredentials: (u, c) => u.password === c.password,
      },
    }))

    Auth.registerGuard('admin', (name) => {
      factoryCalls++
      return createGuard<FakeUser>(name, {
        provider: {
          retrieveById: id => adminUsers[Number(id)] ?? null,
          retrieveByCredentials: c => Object.values(adminUsers).find(u => u.email === c.email) ?? null,
          validateCredentials: (u, c) => u.password === c.password,
        },
      })
    })

    // Factory is lazy — not invoked until first access, then cached.
    expect(factoryCalls).toBe(0)
    const adminGuard = Auth.guard<FakeUser>('admin')
    expect(factoryCalls).toBe(1)
    expect(Auth.guard<FakeUser>('admin')).toBe(adminGuard)
    expect(factoryCalls).toBe(1)

    const webGuard = Auth.guard<FakeUser>('web')

    // Authenticate independently in each guard inside a request scope
    await runWithRequest(makeRequest(), async () => {
      await webGuard.loginUsingId(1)
      expect(await webGuard.check()).toBe(true)
      expect(await webGuard.id()).toBe(1)
      expect((await webGuard.user())?.email).toBe('alice@example.com')

      // Admin guard stays completely unauthenticated!
      expect(await adminGuard.check()).toBe(false)
      expect(await adminGuard.guest()).toBe(true)
      expect(await adminGuard.user()).toBeUndefined()

      // Log into admin guard as a different user
      const ok = await adminGuard.once({ email: 'root@example.com', password: 'admin-secret' })
      expect(ok).toBe(true)
      expect(await adminGuard.id()).toBe(99)
      expect((await adminGuard.user())?.role).toBe('superadmin')

      // Web guard still holds user 1
      expect(await webGuard.id()).toBe(1)

      // Logout admin guard leaves web guard authenticated
      await adminGuard.logout()
      expect(await adminGuard.guest()).toBe(true)
      expect(await webGuard.check()).toBe(true)
    })
  })

  it('Auth.shouldUse() switches active default guard per request without cross-request leakage', async () => {
    const adminUsers: Record<number, FakeUser> = {
      7: { id: 7, email: 'admin@stacks.dev', role: 'admin', password: 'pw' },
    }
    const partnerUsers: Record<number, FakeUser> = {
      12: { id: 12, email: 'partner@stacks.dev', role: 'partner', password: 'pw' },
    }

    Auth.registerGuard('admin', createGuard<FakeUser>('admin', {
      provider: {
        retrieveById: id => adminUsers[Number(id)] ?? null,
        retrieveByCredentials: c => Object.values(adminUsers).find(u => u.email === c.email) ?? null,
        validateCredentials: (u, c) => u.password === c.password,
      },
    }))

    Auth.registerGuard('partner', createGuard<FakeUser>('partner', {
      provider: {
        retrieveById: id => partnerUsers[Number(id)] ?? null,
        retrieveByCredentials: c => Object.values(partnerUsers).find(u => u.email === c.email) ?? null,
        validateCredentials: (u, c) => u.password === c.password,
      },
    }))

    const [resA, resB] = await Promise.all([
      runWithRequest(makeRequest(), async () => {
        Auth.shouldUse('admin')
        const user = await Auth.onceUsingId(7)
        await Bun.sleep(10)
        return {
          guard: Auth.defaultGuard(),
          id: await Auth.id(),
          email: (await Auth.user() as unknown as FakeUser)?.email,
          returnedId: user ? user.id : null,
        }
      }),
      runWithRequest(makeRequest(), async () => {
        Auth.shouldUse('partner')
        const user = await Auth.onceUsingId(12)
        await Bun.sleep(5)
        return {
          guard: Auth.defaultGuard(),
          id: await Auth.id(),
          email: (await Auth.user() as unknown as FakeUser)?.email,
          returnedId: user ? user.id : null,
        }
      }),
    ])

    expect(resA).toEqual({ guard: 'admin', id: 7, email: 'admin@stacks.dev', returnedId: 7 })
    expect(resB).toEqual({ guard: 'partner', id: 12, email: 'partner@stacks.dev', returnedId: 12 })
    // Process-level default remains 'api'
    expect(Auth.defaultGuard()).toBe('api')
  })

  it('onceUsingId authenticates statelessly without invoking onLogin/session creation and returns false for unknown id', async () => {
    let loginHookCalled = 0
    const users: Record<number, FakeUser> = {
      5: { id: 5, email: 'stateless@example.com', role: 'user' },
    }

    const custom = createGuard<FakeUser>('stateless', {
      provider: {
        retrieveById: id => users[Number(id)] ?? null,
      },
      onLogin: () => { loginHookCalled++ },
    })

    Auth.registerGuard('stateless', custom)

    await runWithRequest(makeRequest(), async () => {
      Auth.shouldUse('stateless')

      const missing = await Auth.onceUsingId(999)
      expect(missing).toBe(false)
      expect(await Auth.check()).toBe(false)

      const user = await Auth.onceUsingId(5)
      expect(user).toEqual(users[5] as unknown as typeof user)
      expect(await Auth.check()).toBe(true)
      expect(await Auth.id()).toBe(5)
      expect(Auth.viaRemember()).toBe(false)
      expect(loginHookCalled).toBe(0)
    })

    // Fresh request has no leaked stateless user
    await runWithRequest(makeRequest(), async () => {
      Auth.shouldUse('stateless')
      expect(await Auth.check()).toBe(false)
      expect(await Auth.user()).toBeUndefined()
    })
  })
})

// ============================================================================
// 2. REMEMBER-ME COOKIE TOKENS & Auth.viaRemember()
// ============================================================================

describe('Remember-Me cookie tokens', () => {
  it('generates selector+validator token, hashes validator with SHA-256, and formats stacks_remember cookie', async () => {
    const store = new MemoryRememberTokenStore()
    const created = await createRememberToken(42, { store, maxAge: 3600, secure: true })

    expect(created.cookie).toBe(`${REMEMBER_COOKIE_NAME}=42|${created.selector}|${created.validator}`)
    // The Set-Cookie value is percent-encoded so a user id can never close the
    // cookie pair or add an attribute; the browser sends that form back and
    // the parser decodes it to the same triplet.
    expect(created.setCookie.startsWith(`${REMEMBER_COOKIE_NAME}=42%7C${created.selector}%7C${created.validator}; `)).toBe(true)
    expect(parseRememberCookie(created.setCookie)).toEqual({
      userId: '42',
      selector: created.selector,
      validator: created.validator,
    })
    expect(created.setCookie).toContain('HttpOnly')
    expect(created.setCookie).toContain('SameSite=Lax')
    expect(created.setCookie).toContain('Max-Age=3600')
    expect(created.setCookie).toContain('Secure')

    // Stored record contains SHA-256 hash, NEVER plaintext validator
    const stored = store.findBySelector(created.selector)
    expect(stored).not.toBeNull()
    expect(stored!.validatorHash).toBe(hashRememberValidator(created.validator))
    expect(stored!.validatorHash).not.toBe(created.validator)
    expect(stored!.userId).toBe(42)

    const parsed = parseRememberCookie(created.cookie)
    expect(parsed).toEqual({
      userId: '42',
      selector: created.selector,
      validator: created.validator,
    })

    expect(clearRememberCookie({ secure: true })).toContain(`${REMEMBER_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly`)
  })

  it('verifies in constant time, rotates token on use, and prevents replay of old token', async () => {
    const store = new MemoryRememberTokenStore()
    const t1 = await createRememberToken(7, { store, maxAge: 86_400 })

    const first = await verifyRememberCookie(t1.cookie, store)
    expect(first.valid).toBe(true)
    expect(first.userId).toBe(7)
    expect(first.rotated).toBeDefined()
    expect(first.rotated!.selector).not.toBe(t1.selector)
    expect(first.rotated!.validator).not.toBe(t1.validator)

    // Replaying the consumed cookie MUST fail
    const replay = await verifyRememberCookie(t1.cookie, store)
    expect(replay.valid).toBe(false)
    expect(replay.reason).toBe('not_found')

    // The rotated cookie succeeds and rotates again
    const second = await verifyRememberCookie(first.rotated!.cookie, store)
    expect(second.valid).toBe(true)
    expect(second.userId).toBe(7)
    expect(second.rotated).toBeDefined()
  })

  it('rejects tampered validator and revokes compromised user tokens (theft protection)', async () => {
    const store = new MemoryRememberTokenStore()
    const t1 = await createRememberToken(10, { store })
    const t2 = await createRememberToken(10, { store })
    const otherUser = await createRememberToken(20, { store })

    const tamperedValidator = '0'.repeat(t1.validator.length)
    const tamperedCookie = `${REMEMBER_COOKIE_NAME}=10|${t1.selector}|${tamperedValidator}`

    const res = await verifyRememberCookie(tamperedCookie, store)
    expect(res.valid).toBe(false)
    expect(res.reason).toBe('mismatch')

    // All tokens for user 10 were revoked; user 20's token remains untouched
    expect(store.findBySelector(t1.selector)).toBeNull()
    expect(store.findBySelector(t2.selector)).toBeNull()
    expect(store.findBySelector(otherUser.selector)).not.toBeNull()
  })

  it('rejects expired and malformed cookies and supports revokeRememberTokens()', async () => {
    const store = new MemoryRememberTokenStore()
    const baseNow = 1_700_000_000_000
    const created = await createRememberToken(5, { store, maxAge: 60, now: baseNow })

    const expired = await verifyRememberCookie(created.cookie, store, { now: baseNow + 61_000 })
    expect(expired.valid).toBe(false)
    expect(expired.reason).toBe('expired')
    expect(store.findBySelector(created.selector)).toBeNull()

    expect((await verifyRememberCookie('not-a-valid-cookie', store)).reason).toBe('malformed')
    expect((await verifyRememberCookie(`${REMEMBER_COOKIE_NAME}=5|nothex!|abc`, store)).reason).toBe('malformed')

    const a = await createRememberToken(88, { store })
    const b = await createRememberToken(88, { store })
    const c = await createRememberToken(99, { store })
    expect(store.size).toBe(3)

    await revokeRememberTokens(88, store)
    expect(store.findBySelector(a.selector)).toBeNull()
    expect(store.findBySelector(b.selector)).toBeNull()
    expect(store.findBySelector(c.selector)).not.toBeNull()
  })

  it('wires Auth.viaRemember() to return true when authenticated via remember cookie and false otherwise', async () => {
    const store = new MemoryRememberTokenStore()
    const users: Record<number, FakeUser> = {
      42: { id: 42, email: 'remembered@example.com', role: 'member' },
    }

    const web = createGuard<FakeUser>('web', {
      provider: { retrieveById: id => users[Number(id)] ?? null },
      rememberStore: store,
    })
    Auth.registerGuard('web', web)

    const token = await createRememberToken(42, { store })

    // Request carrying the stacks_remember cookie authenticates via remember-me
    await runWithRequest(makeRequest({ cookie: token.cookie }), async () => {
      Auth.shouldUse('web')
      const user = await Auth.user() as unknown as FakeUser
      expect(user).toEqual(users[42]!)
      expect(Auth.viaRemember()).toBe(true)
      // The rotated cookie is a Set-Cookie header, so its value is encoded.
      const rotated = web.rotatedRememberCookie()!
      expect(rotated.startsWith(`${REMEMBER_COOKIE_NAME}=42%7C`)).toBe(true)
      const reissued = parseRememberCookie(rotated)
      expect(reissued?.userId).toBe('42')
      expect(reissued?.selector).not.toBe(token.selector)

      // After logout, viaRemember returns false and tokens are revoked
      await Auth.logout()
      expect(Auth.viaRemember()).toBe(false)
      expect(store.listForUser(42)).toHaveLength(0)
    })

    // Normal login sets viaRemember() to false
    await runWithRequest(makeRequest(), async () => {
      Auth.shouldUse('web')
      await web.loginUsingId(42)
      expect(await Auth.check()).toBe(true)
      expect(Auth.viaRemember()).toBe(false)
    })
  })
})

// ============================================================================
// 3. POLICY & GATE STATUS DENIALS
// ============================================================================

describe('AuthorizationResponse & Policy HTTP status denials', () => {
  it('AuthorizationResponse.denyAsNotFound() sets status 404 and authorize() throws 404 AuthorizationException', () => {
    const res = AuthorizationResponse.denyAsNotFound('Secret project not found', 'PROJECT_HIDDEN')
    expect(res.isAllowed).toBe(false)
    expect(res.denied()).toBe(true)
    expect(res.status).toBe(404)
    expect(res.message).toBe('Secret project not found')
    expect(res.code).toBe('PROJECT_HIDDEN')

    let caught: unknown
    try {
      res.authorize()
    }
    catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(AuthorizationException)
    expect((caught as AuthorizationException).status).toBe(404)
    expect((caught as AuthorizationException).message).toBe('Secret project not found')
    expect((caught as AuthorizationException).code).toBe('PROJECT_HIDDEN')
  })

  it('AuthorizationResponse.denyWithStatus() sets custom status and authorize() propagates it', () => {
    const res = AuthorizationResponse.denyWithStatus(410, 'Resource has been archived', 'ARCHIVED')
    expect(res.status).toBe(410)

    let caught: unknown
    try {
      res.authorize()
    }
    catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(AuthorizationException)
    expect((caught as AuthorizationException).status).toBe(410)
    expect((caught as AuthorizationException).code).toBe('ARCHIVED')
  })

  it('Gate.authorize() propagates 404 and custom status from gates and BasePolicy helpers', async () => {
    class SecretDoc {
      constructor(public ownerId: number, public locked = false) {}
    }

    class SecretDocPolicy extends BasePolicy<SecretDoc> {
      view(user: any, doc: SecretDoc) {
        if (user?.id !== doc.ownerId)
          return this.denyAsNotFound('Document not found', 'DOC_404')
        return this.allow()
      }

      update(user: any, doc: SecretDoc) {
        if (doc.locked)
          return this.denyWithStatus(423, 'Document is locked', 'DOC_LOCKED')
        return user?.id === doc.ownerId
      }
    }

    Gate.policy('SecretDoc' as any, SecretDocPolicy)
    Gate.define('beta-feature', () => AuthorizationResponse.denyWithStatus(402, 'Upgrade required', 'PAYWALL'))

    const doc = new SecretDoc(1, true)
    const otherUser = { id: 2, email: 'other@example.com' } as any
    const owner = { id: 1, email: 'owner@example.com' } as any

    // Policy denyAsNotFound -> 404
    let err404: AuthorizationException | undefined
    try {
      await Gate.authorize('view', otherUser, doc)
    }
    catch (err) {
      err404 = err as AuthorizationException
    }
    expect(err404).toBeInstanceOf(AuthorizationException)
    expect(err404!.status).toBe(404)
    expect(err404!.code).toBe('DOC_404')

    // Policy denyWithStatus(423) -> 423
    let err423: AuthorizationException | undefined
    try {
      await Gate.authorize('update', owner, doc)
    }
    catch (err) {
      err423 = err as AuthorizationException
    }
    expect(err423).toBeInstanceOf(AuthorizationException)
    expect(err423!.status).toBe(423)
    expect(err423!.code).toBe('DOC_LOCKED')

    // Inline gate denyWithStatus(402) -> 402
    let err402: AuthorizationException | undefined
    try {
      await Gate.authorize('beta-feature', owner)
    }
    catch (err) {
      err402 = err as AuthorizationException
    }
    expect(err402).toBeInstanceOf(AuthorizationException)
    expect(err402!.status).toBe(402)

    // Reserved policy helpers cannot be invoked as abilities (fail-closed)
    expect(await Gate.allows('denyAsNotFound', owner, doc)).toBe(false)
    expect(await Gate.allows('denyWithStatus', owner, doc)).toBe(false)
  })
})
