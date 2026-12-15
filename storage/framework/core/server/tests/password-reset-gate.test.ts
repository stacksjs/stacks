import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { parsePasswordResetPage, passwordResetPageGate, resolveAppOwnedResetPaths } from '../src/password-reset-gate'

describe('parsePasswordResetPage', () => {
  it('returns null for unrelated paths', () => {
    expect(parsePasswordResetPage('/login', new URLSearchParams())).toBeNull()
    expect(parsePasswordResetPage('/forgot-password', new URLSearchParams())).toBeNull()
    expect(parsePasswordResetPage('/password/verify-token', new URLSearchParams())).toBeNull()
    expect(parsePasswordResetPage('/api/password/reset', new URLSearchParams())).toBeNull()
  })

  it('parses /reset-password query params', () => {
    const parsed = parsePasswordResetPage(
      '/reset-password',
      new URLSearchParams('token=abc123&email=chris%40stacksjs.com'),
    )
    expect(parsed).toEqual({
      localePrefix: '',
      token: 'abc123',
      email: 'chris@stacksjs.com',
    })
  })

  it('parses /password/reset/:token with trailing slash and locale prefix', () => {
    const parsed = parsePasswordResetPage(
      '/de/password/reset/tok-99/',
      new URLSearchParams('email=glenn%40stacksjs.com'),
    )
    expect(parsed).toEqual({
      localePrefix: '/de',
      token: 'tok-99',
      email: 'glenn@stacksjs.com',
    })
  })
})

describe('passwordResetPageGate', () => {
  it('ignores non-GET/HEAD requests', async () => {
    const url = new URL('https://projectshq.org/reset-password')
    const res = await passwordResetPageGate(new Request(url, { method: 'POST' }), url)
    expect(res).toBeNull()
  })

  it('redirects unauthenticated GET /reset-password without token or email to /login with empty body', async () => {
    const url = new URL('https://projectshq.org/reset-password')
    const res = await passwordResetPageGate(new Request(url), url)
    expect(res).not.toBeNull()
    expect(res!.status).toBe(302)
    expect(res!.headers.get('location')).toBe('/login')
    expect(res!.headers.get('cache-control')).toBe('no-store')
    expect(await res!.text()).toBe('')
  })

  it('preserves locale prefix when redirecting missing params', async () => {
    const url = new URL('https://projectshq.org/fr/reset-password?token=only-token')
    const res = await passwordResetPageGate(new Request(url), url)
    expect(res!.status).toBe(302)
    expect(res!.headers.get('location')).toBe('/fr/login')
  })

  it('redirects invalid or expired tokens to /login?error=reset_expired with empty body', async () => {
    const url = new URL('https://projectshq.org/reset-password?token=expired&email=chris%40stacksjs.com')
    const res = await passwordResetPageGate(new Request(url), url, {
      verifyToken: async () => false,
    })
    expect(res).not.toBeNull()
    expect(res!.status).toBe(302)
    expect(res!.headers.get('location')).toBe('/login?error=reset_expired')
    expect(res!.headers.get('cache-control')).toBe('no-store')
    expect(await res!.text()).toBe('')
  })

  it('allows rendering when the token verifier confirms the token is valid', async () => {
    const seen: Array<{ token: string, email: string }> = []
    const url = new URL('https://projectshq.org/password/reset/valid-token?email=chris%40stacksjs.com')
    const res = await passwordResetPageGate(new Request(url), url, {
      verifyToken: async (params) => {
        seen.push(params)
        return true
      },
    })
    expect(res).toBeNull()
    expect(seen).toEqual([{ token: 'valid-token', email: 'chris@stacksjs.com' }])
  })

  it('fails closed when apiBase is missing and no custom verifier is provided', async () => {
    const url = new URL('https://projectshq.org/reset-password?token=tok&email=chris%40stacksjs.com')
    const res = await passwordResetPageGate(new Request(url), url)
    expect(res!.status).toBe(302)
    expect(res!.headers.get('location')).toBe('/login?error=reset_expired')
  })

  describe('HTTP verification against apiBase', () => {
    let server: ReturnType<typeof Bun.serve>
    let apiBase: string

    beforeAll(() => {
      server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        async fetch(req) {
          const path = new URL(req.url).pathname
          if (req.method === 'POST' && path === '/password/verify-token') {
            // Confirm double-submit CSRF cookie and header are sent and match.
            const csrfHeader = req.headers.get('x-csrf-token') ?? ''
            const cookie = req.headers.get('cookie') ?? ''
            if (!csrfHeader || !cookie.includes(`X-CSRF-Token=${csrfHeader}`))
              return Response.json({ error: 'CSRF mismatch' }, { status: 403 })

            const body = await req.json() as { token?: string, email?: string }
            if (body.token === 'good-token' && body.email === 'chris@stacksjs.com')
              return Response.json({ message: 'Token is valid' }, { status: 200 })

            return Response.json({ error: 'Invalid or expired reset token' }, { status: 400 })
          }
          return new Response('Not Found', { status: 404 })
        },
      })
      apiBase = `http://127.0.0.1:${server.port}`
    })

    afterAll(() => {
      server?.stop(true)
    })

    it('passes double-submit CSRF and allows valid tokens', async () => {
      const url = new URL('https://projectshq.org/reset-password?token=good-token&email=chris%40stacksjs.com')
      const res = await passwordResetPageGate(new Request(url), url, { apiBase })
      expect(res).toBeNull()
    })

    it('redirects rejected tokens to /login?error=reset_expired', async () => {
      const url = new URL('https://projectshq.org/reset-password?token=stale-token&email=chris%40stacksjs.com')
      const res = await passwordResetPageGate(new Request(url), url, { apiBase })
      expect(res).not.toBeNull()
      expect(res!.status).toBe(302)
      expect(res!.headers.get('location')).toBe('/login?error=reset_expired')
    })

    it('passes through when the app ships its own reset-password view', async () => {
      const viewsDir = mkdtempSync(join(tmpdir(), 'stacks-reset-views-'))
      try {
        writeFileSync(join(viewsDir, 'reset-password.stx'), '<h1>Reset</h1>')
        const ownedPaths = resolveAppOwnedResetPaths(viewsDir)
        expect(ownedPaths.has('/reset-password')).toBe(true)
        expect(ownedPaths.has('/password/reset')).toBe(false)

        const ownUrl = new URL('https://hq.training/reset-password?token=only-token')
        expect(await passwordResetPageGate(new Request(ownUrl), ownUrl, { apiBase, ownedPaths })).toBeNull()

        const localizedUrl = new URL('https://hq.training/de/reset-password?token=only-token')
        expect(await passwordResetPageGate(new Request(localizedUrl), localizedUrl, { apiBase, ownedPaths })).toBeNull()

        // Framework-owned /password/reset still enforces the gate.
        const defaultUrl = new URL('https://hq.training/password/reset?token=only-token')
        const gated = await passwordResetPageGate(new Request(defaultUrl), defaultUrl, { apiBase, ownedPaths })
        expect(gated?.status).toBe(302)
      }
      finally {
        rmSync(viewsDir, { recursive: true, force: true })
      }
    })
  })
})
