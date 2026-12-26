import { Buffer } from 'node:buffer'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from '@stacksjs/config'
import { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig, resetDatabaseConnection } from '@stacksjs/database/runtime'
import { ormReady } from '@stacksjs/orm'
import { enhanceRequest, runWithRequest } from '@stacksjs/router'
import { makeHash } from '@stacksjs/security'
import { createApiKey, clearApiKeyCache, verifyApiKey } from '../src/api-keys'
import { Auth } from '../src/authentication'
import { findAuthUserByEmail } from '../src/credential-user'
import { createGuard } from '../src/guards'
import { migrateImpersonationTables } from '../src/impersonation-store'
import {
  generateOidcSigningKey,
  getDefaultOidcSigningKey,
  issueIdToken,
  OidcTokenVerificationError,
  resetDefaultOidcSigningKey,
  verifyIdToken,
} from '../src/oauth-oidc'
import { changePassword, revokeAccountCredentials } from '../src/password/credentials'
import { RateLimiter } from '../src/rate-limiter'
import { flushRbacCache, setRbacStore } from '../src/rbac'
import { createBqbRbacStore } from '../src/rbac-store-bqb'
import {
  createRememberToken,
  DatabaseRememberTokenStore,
  revokePresentedRememberToken,
  MemoryRememberTokenStore,
  verifyRememberCookie,
  type RememberTokenRecord,
  type RememberTokenStore,
} from '../src/remember-me'
import { sessionLogin } from '../src/session-auth'
import { confirmUserPassword } from '../src/team-seats'
import { createToken } from '../src/tokens'
import { ensureFrameworkAuthTables } from './helpers/auth-schema'

interface FakeUser {
  id: number
  email: string
  password: string
}

function makeRequest(headers: Record<string, string> = {}, method = 'GET'): any {
  const req = new Request('https://app.test/api/test', { method, headers }) as any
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

describe('@stacksjs/auth Round 7 P0 security hardening', () => {
  let releaseLock: () => void
  let tempDir: string
  let realUserPasswordHash: string
  const realUserEmail = 'alice.r7@example.test'
  const realUserPassword = 'CorrectHorseBatteryStaple99!'

  beforeAll(async () => {
    releaseLock = await acquireDbConfigLock()
    tempDir = mkdtempSync(join(tmpdir(), 'stacks-auth-r7-'))
    const dbPath = join(tempDir, 'auth-r7.sqlite')
    await ensureDatabaseConfigLoaded()
    initializeDbConfig({
      app: { env: 'testing' },
      database: {
        default: 'sqlite',
        connections: { sqlite: { database: dbPath } },
        queryLogging: { enabled: false },
      },
    })
    await ormReady

    await db.unsafe(`CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password TEXT NOT NULL,
      password_changed_at TEXT,
      last_login_at TEXT,
      deleted_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`).execute()
    await db.unsafe(`CREATE TABLE IF NOT EXISTS roles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      guard_name TEXT NOT NULL DEFAULT 'web',
      description TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT
    )`).execute()
    await db.unsafe(`CREATE TABLE IF NOT EXISTS user_roles (
      user_id INTEGER NOT NULL,
      role_id INTEGER NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`).execute()
    await ensureFrameworkAuthTables()
    await migrateImpersonationTables()

    realUserPasswordHash = await makeHash(realUserPassword, { algorithm: 'bcrypt' })
    await db.insertInto('users').values([
      { id: 1, name: 'Admin Alice', email: realUserEmail, password: realUserPasswordHash },
      { id: 2, name: 'Member Bob', email: 'bob.r7@example.test', password: realUserPasswordHash },
    ]).execute()
    await db.insertInto('roles').values({ id: 1, name: 'super-admin', guard_name: 'platform' }).execute()
    await db.insertInto('user_roles').values({ user_id: 1, role_id: 1 }).execute()
  })

  afterEach(() => {
    Auth.resetGuards()
    Auth.clearState()
    Auth.useRememberTokenStore(new MemoryRememberTokenStore())
    RateLimiter.useMemoryStore()
    resetDefaultOidcSigningKey()
    clearApiKeyCache()
  })

  afterAll(async () => {
    await resetDatabaseConnection()
    rmSync(tempDir, { recursive: true, force: true })
    releaseLock()
  })

  describe('a user read by email', () => {
    test('is the stored one: saving it updates its row', async () => {
      const email = `stored-${crypto.randomUUID()}@example.invalid`
      await db.insertInto('users').values({ name: 'Before', email, password: await makeHash('secret-Pass-1') }).execute()

      const user = await findAuthUserByEmail(email) as unknown as { name: string, save: () => unknown }
      user.name = 'After'
      // It was built as a new record, so this validated every field and threw.
      await user.save()

      expect(await db.selectFrom('users').where('email', '=', email).select(['name']).execute()).toEqual([{ name: 'After' }])
    })
  })

  describe('1. Auth bypass via id-field injection blocked', () => {
    test('StatefulAuthGuard.login() and attempt() never skip password validation when id is injected', async () => {
      const users: Record<number, FakeUser> = {
        1: { id: 1, email: 'admin@example.com', password: 'real-secret-password' },
      }
      const guard = createGuard<FakeUser>('admin', {
        provider: {
          retrieveById: id => users[Number(id)] ?? null,
          retrieveByCredentials: c => Object.values(users).find(u => u.email === c.email) ?? null,
          validateCredentials: (u, c) => u.password === c.password,
        },
      })

      await runWithRequest(makeRequest(), async () => {
        // Attack 1: wrong password + injected id field
        const bypassWithWrongPw = await guard.login({
          email: 'admin@example.com',
          password: 'wrong-password',
          id: 1,
        } as any)
        expect(bypassWithWrongPw).toBeNull()
        expect(await guard.check()).toBe(false)

        // Attack 2: bare { id: 1 } object with no password
        const bypassWithBareId = await guard.login({ id: 1 } as any)
        expect(bypassWithBareId).toBeNull()
        expect(await guard.check()).toBe(false)

        // Attack 3: attempt() with injected id and wrong password
        expect(await guard.attempt({ email: 'admin@example.com', password: 'wrong', id: 1 } as any)).toBe(false)
        expect(await guard.check()).toBe(false)

        // Legitimate credentials succeed
        const ok = await guard.login({ email: 'admin@example.com', password: 'real-secret-password' })
        expect(ok?.user.id).toBe(1)
        expect(await guard.check()).toBe(true)

        await guard.logout()
        expect(await guard.check()).toBe(false)

        // Trusted server-side loginUsingId and loginUser still work
        const byId = await guard.loginUsingId(1)
        expect(byId?.user.id).toBe(1)
        await guard.logout()
        const byUser = await guard.loginUser(users[1]!)
        expect(byUser?.user.id).toBe(1)
      })
    })

    test('Auth.guard("api").login({ id: 1 }) never calls loginUsingId or issues a token without valid credentials', async () => {
      await runWithRequest(makeRequest(), async () => {
        const apiGuard = Auth.guard('api')
        expect(await apiGuard.login({ id: 1 } as any)).toBeNull()
        expect(await apiGuard.login({ email: realUserEmail, password: 'wrong', id: 1 } as any)).toBeNull()
        expect(await apiGuard.check()).toBe(false)
      })
    })
  })

  describe('2. OIDC signing-key isolation, no unauthenticated key destruction, & multi-audience azp', () => {
    test('verifyIdToken() with mismatched alg never generates or overwrites cached signing keys', async () => {
      const rsKey = await getDefaultOidcSigningKey('RS256')
      const now = 1_760_000_000
      const validRsToken = await issueIdToken({
        sub: 'user-1',
        iss: 'https://id.example.com',
        aud: 'client-1',
        issuedAt: now,
        expiresInSeconds: 600,
      }, rsKey)

      // Attacker sends forged ES256 token to verifyIdToken without explicit keys
      const forgedHeader = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: 'attacker-kid' })).toString('base64url')
      const forgedPayload = Buffer.from(JSON.stringify({ sub: 'admin', iss: 'https://id.example.com', aud: 'client-1', exp: now + 600, iat: now })).toString('base64url')
      const forgedEs256 = `${forgedHeader}.${forgedPayload}.AAAA`

      await expect(verifyIdToken(forgedEs256, { nowSeconds: now })).rejects.toThrow(OidcTokenVerificationError)

      // Cached RS256 key must be completely untouched and still verify the original token
      const rsKeyAfter = await getDefaultOidcSigningKey('RS256')
      expect(rsKeyAfter.kid).toBe(rsKey.kid)

      const verified = await verifyIdToken(validRsToken, {
        issuer: 'https://id.example.com',
        audience: 'client-1',
        nowSeconds: now + 10,
      })
      expect(verified.payload.sub).toBe('user-1')

      // RS256 and ES256 default keys coexist in the algorithm-keyed Map without clobbering each other
      const esKey = await getDefaultOidcSigningKey('ES256')
      expect(esKey.alg).toBe('ES256')
      expect((await getDefaultOidcSigningKey('RS256')).kid).toBe(rsKey.kid)
    })

    test('verifyIdToken() enforces OIDC Core §3.1.3.7 azp check on multi-audience tokens', async () => {
      const key = await generateOidcSigningKey('ES256', 'azp-test')
      const now = 1_760_000_000

      const missingAzp = await issueIdToken({
        sub: 'u1',
        iss: 'https://id.example.com',
        aud: ['client-a', 'client-b'],
        issuedAt: now,
        expiresInSeconds: 600,
      }, key)

      await expect(verifyIdToken(missingAzp, {
        keys: [key],
        audience: 'client-a',
        nowSeconds: now,
      })).rejects.toThrow(/azp/i)

      const wrongAzp = await issueIdToken({
        sub: 'u1',
        iss: 'https://id.example.com',
        aud: ['client-a', 'client-b'],
        azp: 'client-a',
        issuedAt: now,
        expiresInSeconds: 600,
      }, key)

      await expect(verifyIdToken(wrongAzp, {
        keys: [key],
        audience: 'client-b',
        nowSeconds: now,
      })).rejects.toThrow(/azp/i)

      const matched = await verifyIdToken(wrongAzp, {
        keys: [key],
        audience: 'client-a',
        nowSeconds: now,
      })
      expect(matched.payload.azp).toBe('client-a')
    })
  })

  describe('3. Built-in web guard rate limiting & constant-time defense', () => {
    test('web guard enforces RateLimiter lockout and resets on valid login', async () => {
      const webGuard = Auth.guard('web')

      await runWithRequest(makeRequest(), async () => {
        for (let i = 0; i < 5; i++) {
          expect(await webGuard.validate({ email: realUserEmail, password: 'wrong-password' })).toBe(false)
        }

        // After 5 failures, even the correct password is rejected while locked out
        expect(await RateLimiter.isRateLimited(realUserEmail)).toBe(true)
        expect(await webGuard.login({ email: realUserEmail, password: realUserPassword })).toBeNull()

        // After lockout is cleared, valid credentials succeed
        await RateLimiter.resetAttempts(realUserEmail)
        const loggedIn = await webGuard.login({ email: realUserEmail, password: realUserPassword })
        expect(loggedIn?.user?.id).toBe(1)
      })
    })
  })

  describe('Guesses sent at the same time', () => {
    test('only as many as the limit allows are told the password was wrong', async () => {
      const { listen, off } = await import('@stacksjs/events')
      const reasons: string[] = []
      const heard = (event: { email: string | null, reason: string }) => { if (event.email === realUserEmail) reasons.push(event.reason) }
      listen('user:login-failed', heard as never)
      try {
        const answers = await Promise.all(Array.from({ length: 12 }, () => Auth.attempt({ email: realUserEmail, password: 'wrong-password' })))
        expect(answers.every(answer => answer === false)).toBe(true)
      }
      finally {
        off('user:login-failed', heard as never)
      }
      expect(reasons.filter(reason => reason === 'invalid-credentials')).toHaveLength(5)
      expect(reasons.filter(reason => reason === 'locked')).toHaveLength(7)
    })

    test('the right password is refused when the others locked the account while it was hashed', async () => {
      for (const signIn of [
        () => Auth.attempt({ email: realUserEmail, password: realUserPassword }),
        () => sessionLogin(realUserEmail, realUserPassword).then(() => true, (error: { status?: number }) => error.status),
        () => confirmUserPassword(1, realUserPassword),
        () => changePassword(1, realUserPassword, 'A-new-correct-horse-7!').then(result => result.success),
      ]) {
        let reads = 0
        RateLimiter.useStore({
          get: () => reads++ === 0 ? undefined : { attempts: 0, lockedUntil: Date.now() + 60_000 },
          delete: () => { throw new Error('a refused sign-in must not clear the lockout') },
          recordFailedAttempt: () => false,
        })
        expect([false, 429]).toContain(await signIn() as never)
        expect(reads).toBe(2)
      }
    })
  })

  describe('4. Remember-me atomic consumption & full revocation across all credential sweeps', () => {
    test('concurrent verifyRememberCookie calls allow ONLY one winner via atomic consumeBySelector (memory + SQLite)', async () => {
      // Async store simulating network/DB latency between findBySelector and consumeBySelector
      const records = new Map<string, RememberTokenRecord>()
      const asyncStore: RememberTokenStore = {
        async save(rec) { records.set(rec.selector, { ...rec }) },
        async findBySelector(sel) {
          await Bun.sleep(5)
          const r = records.get(sel)
          return r ? { ...r } : null
        },
        async deleteBySelector(sel) { records.delete(sel) },
        async deleteAllForUser(uid) {
          for (const [k, v] of records) {
            if (String(v.userId) === String(uid)) records.delete(k)
          }
        },
        async consumeBySelector(sel, validatorHash) {
          const existing = records.get(sel)
          if (!existing || existing.validatorHash !== validatorHash)
            return false
          return records.delete(sel)
        },
      }

      const token = await createRememberToken(1, { store: asyncStore })
      const [r1, r2, r3] = await Promise.all([
        verifyRememberCookie(token.cookie, asyncStore),
        verifyRememberCookie(token.cookie, asyncStore),
        verifyRememberCookie(token.cookie, asyncStore),
      ])

      const winners = [r1, r2, r3].filter(r => r.valid)
      const losers = [r1, r2, r3].filter(r => !r.valid)
      expect(winners).toHaveLength(1)
      expect(losers).toHaveLength(2)

      // Real SQLite DatabaseRememberTokenStore atomic DELETE ... WHERE selector = ? AND validator_hash = ?
      const dbStore = new DatabaseRememberTokenStore('remember_tokens')
      await dbStore.ensureSchema()
      const dbTok = await createRememberToken(1, { store: dbStore })
      const [d1, d2] = await Promise.all([
        verifyRememberCookie(dbTok.cookie, dbStore),
        verifyRememberCookie(dbTok.cookie, dbStore),
      ])
      expect([d1, d2].filter(r => r.valid)).toHaveLength(1)
      expect([d1, d2].filter(r => !r.valid)).toHaveLength(1)
    })

    test('StatefulAuthGuard.logout() revokes remember tokens even when user() was not called prior to logout()', async () => {
      const store = new MemoryRememberTokenStore()
      const users: Record<number, FakeUser> = {
        1: { id: 1, email: 'a@example.com', password: 'pw' },
      }
      const guard = createGuard<FakeUser>('web-r7', {
        provider: { retrieveById: id => users[Number(id)] ?? null },
        rememberStore: store,
      })

      const token = await createRememberToken(1, { store })
      expect(store.listForUser(1)).toHaveLength(1)

      await runWithRequest(makeRequest({ cookie: token.cookie }), async () => {
        // Call logout() directly WITHOUT calling guard.user() first
        await guard.logout()
      })

      expect(store.listForUser(1)).toHaveLength(0)
    })

    test('signing out leaves the remember tokens of other devices, whichever guard signs out', async () => {
      const store = new MemoryRememberTokenStore()
      Auth.useRememberTokenStore(store)
      const guard = createGuard<FakeUser>('web-r7-devices', {
        provider: { retrieveById: id => ({ id: Number(id), email: 'a@example.com', password: 'pw' }) },
        rememberStore: store,
      })

      for (const logout of [() => guard.logout(), () => Auth.logout()]) {
        const phone = await createRememberToken(1, { store })
        const laptop = await createRememberToken(1, { store })
        await runWithRequest(enhanceRequest(makeRequest({ cookie: laptop.cookie })), logout)
        expect(store.listForUser(1).map(record => record.selector)).toEqual([phone.selector])
        expect((await verifyRememberCookie(laptop.cookie, store)).valid).toBe(false)
        store.clear()
      }
    })

    test('signing out with a cookie another request just exchanged leaves nothing to sign back in with', async () => {
      const store = new MemoryRememberTokenStore()
      Auth.useRememberTokenStore(store)
      const token = await createRememberToken(1, { store })
      // A page request exchanged the cookie; the browser has not seen the new one yet.
      const page = await verifyRememberCookie(token.cookie, store, { graceSeconds: 30 })
      expect(page.valid && page.rotated).toBeTruthy()

      await runWithRequest(enhanceRequest(makeRequest({ cookie: token.cookie })), () => Auth.logout())
      expect(store.size).toBe(0)
    })

    test('a selector without its validator signs nobody out', async () => {
      const store = new MemoryRememberTokenStore()
      const token = await createRememberToken(1, { store })
      const forged = `stacks_remember=${encodeURIComponent(`1|${token.selector}|${'0'.repeat(64)}`)}`
      await revokePresentedRememberToken(makeRequest({ cookie: forged }), store)
      expect(store.listForUser(1)).toHaveLength(1)
    })

    test('revokeAccountCredentials(), Auth.logoutOtherDevices(), and Auth.logout() all revoke remember tokens', async () => {
      const store = new MemoryRememberTokenStore()
      Auth.useRememberTokenStore(store)

      // 1. revokeAccountCredentials()
      await createRememberToken(1, { store })
      expect(store.listForUser(1)).toHaveLength(1)
      await revokeAccountCredentials(1)
      expect(store.listForUser(1)).toHaveLength(0)

      // 2. Auth.logoutOtherDevices()
      await createRememberToken(1, { store })
      expect(store.listForUser(1)).toHaveLength(1)
      await Auth.logoutOtherDevices(realUserPassword, {
        user: { id: 1, password: realUserPasswordHash } as any,
      })
      expect(store.listForUser(1)).toHaveLength(0)

      // 3. Auth.logout() (apiLogout)
      const rem = await createRememberToken(1, { store })
      const tok = await createToken(1, 'logout-test', ['*'], { withRefreshToken: false })
      expect(store.listForUser(1)).toHaveLength(1)

      await runWithRequest(
        enhanceRequest(makeRequest({ authorization: `Bearer ${tok.plainTextToken}`, cookie: rem.cookie })),
        async () => {
          await Auth.logout()
        },
      )
      expect(store.listForUser(1)).toHaveLength(0)
    })
  })

  describe('5. Rejected & active impersonation requests never leak actor wildcard token', () => {
    test('rejected impersonation and active impersonation both keep currentAccessToken() undefined', async () => {
      const previousImpersonation = config.auth.impersonation
      setRbacStore(createBqbRbacStore())
      flushRbacCache()
      config.auth.impersonation = {
        enabled: true,
        eligible: async id => id === 1 || id === 2,
      }
      try {
        const actorToken = await createToken(1, 'admin-session', ['*'], { withRefreshToken: false })

        const makeImpReq = (method: string, impHeader?: string) =>
          enhanceRequest(new Request('https://app.test/api/health', {
            method,
            headers: {
              authorization: `Bearer ${actorToken.plainTextToken}`,
              ...(impHeader ? { 'x-stacks-impersonation': impHeader } : {}),
            },
          }) as any)

        const grant = await runWithRequest(makeImpReq('GET'), () => Auth.startImpersonation(2, 'Support audit'))

        // Rejected impersonation (POST is disallowed) MUST NOT leak actor's wildcard token
        await runWithRequest(makeImpReq('POST', grant.credential), async () => {
          expect(await Auth.getUserFromToken(actorToken.plainTextToken)).toBeUndefined()
          expect(await Auth.currentAccessToken()).toBeUndefined()
          expect(await Auth.tokenCan('*')).toBe(false)
        })

        // Rejected impersonation (bogus credential) MUST NOT leak actor's wildcard token
        await runWithRequest(makeImpReq('GET', `stacks_imp_${'f'.repeat(80)}`), async () => {
          expect(await Auth.getUserFromToken(actorToken.plainTextToken)).toBeUndefined()
          expect(await Auth.currentAccessToken()).toBeUndefined()
          expect(await Auth.tokenCan('*')).toBe(false)
        })

        // Active impersonation (valid GET) returns subject user #2, NEVER exposes actor #1's wildcard token
        await runWithRequest(makeImpReq('GET', grant.credential), async () => {
          const subject = await Auth.getUserFromToken(actorToken.plainTextToken)
          expect(Number(subject?.id)).toBe(2)
          expect(await Auth.currentAccessToken()).toBeUndefined()
          expect(await Auth.tokenCan('*')).toBe(false)
        })
      }
      finally {
        config.auth.impersonation = previousImpersonation
        flushRbacCache()
      }
    })
  })

  describe('6. Auth default guard delegation & Origin: null API key bypass prevention', () => {
    test('Auth.attempt(), Auth.login(), and Auth.loginUsingId() delegate to active default guard', async () => {
      const users: Record<number, FakeUser> = {
        77: { id: 77, email: 'partner@example.com', password: 'partner-password' },
      }
      const partnerGuard = createGuard<FakeUser>('partner', {
        provider: {
          retrieveById: id => users[Number(id)] ?? null,
          retrieveByCredentials: c => Object.values(users).find(u => u.email === c.email) ?? null,
          validateCredentials: (u, c) => u.password === c.password,
        },
      })
      Auth.registerGuard('partner', partnerGuard)

      await runWithRequest(makeRequest(), async () => {
        Auth.shouldUse('partner')

        expect(await Auth.attempt({ email: 'partner@example.com', password: 'wrong' })).toBe(false)
        expect(await Auth.check()).toBe(false)

        expect(await Auth.attempt({ email: 'partner@example.com', password: 'partner-password' })).toBe(true)
        expect(await Auth.id()).toBe(77)

        await Auth.logout()
        expect(await Auth.check()).toBe(false)

        const loginRes = await Auth.login({ email: 'partner@example.com', password: 'partner-password' }) as unknown as { user: FakeUser } | null
        expect(loginRes?.user.id).toBe(77)

        await Auth.logout()
        const idRes = await Auth.loginUsingId(77) as unknown as { user: FakeUser } | null
        expect(idRes?.user.id).toBe(77)
        expect(await Auth.id()).toBe(77)
      })
    })

    test('verifyApiKey() rejects Origin: null without falling back to Referer', async () => {
      const created = await createApiKey({
        owner: { type: 'User', id: 1 },
        name: 'Browser publishable key',
        kind: 'publishable',
        scopes: ['read'],
        allowedOrigins: ['https://allowed.example.com'],
      })

      // Attack: sandboxed iframe sends Origin: null + allowed Referer -> MUST BE REJECTED
      const nullOriginReq = new Request('https://api.example.com/v1/items', {
        headers: {
          'x-api-key': created.plaintext,
          'origin': 'null',
          'referer': 'https://allowed.example.com/dashboard',
        },
      })
      const denied = await verifyApiKey(nullOriginReq, { scopes: ['read'] })
      expect(denied.ok).toBe(false)
      if (!denied.ok) {
        expect(denied.status).toBe(403)
        expect(denied.reason).toBe('origin')
      }

      // Legitimate request with matching Origin succeeds
      const okOriginReq = new Request('https://api.example.com/v1/items', {
        headers: {
          'x-api-key': created.plaintext,
          'origin': 'https://allowed.example.com',
        },
      })
      expect((await verifyApiKey(okOriginReq, { scopes: ['read'] })).ok).toBe(true)

      // Legitimate request with NO Origin header and matching Referer succeeds
      const okRefererReq = new Request('https://api.example.com/v1/items', {
        headers: {
          'x-api-key': created.plaintext,
          'referer': 'https://allowed.example.com/app',
        },
      })
      expect((await verifyApiKey(okRefererReq, { scopes: ['read'] })).ok).toBe(true)
    })
  })
})
