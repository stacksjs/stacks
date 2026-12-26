import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Tenancy } from '@stacksjs/orm'
import ResolveTenant, { resolveTenantId } from '../../storage/framework/defaults/app/Middleware/ResolveTenant'
import SiteDomain from '../../storage/framework/defaults/app/Models/SiteDomain'
import MailPreference from '../../storage/framework/defaults/app/Models/MailPreference'
import Cart from '../../storage/framework/defaults/app/Models/commerce/Cart'
import Card from '../../storage/framework/defaults/app/Models/Card'
import CardComment from '../../storage/framework/defaults/app/Models/CardComment'
import Comment from '../../storage/framework/defaults/app/Models/Comment'
import AnalyticsEvent from '../../storage/framework/defaults/app/Models/AnalyticsEvent'
import User from '../../storage/framework/defaults/app/Models/User'

const ROOT = join(import.meta.dir, '../..')

describe('Wave 2 security hardening: ResolveTenant, default models, buddy routes & logout', () => {
  it('blocks spoofed X-Tenant-ID from authenticated user in another tenant', async () => {
    const req = {
      url: 'https://app.example.com/api/items',
      headers: new Headers({ 'host': 'app.example.com', 'x-tenant-id': 'victim-tenant' }),
      _authenticatedUser: { id: 1, tenant_id: 'own-tenant' },
    }
    await expect(resolveTenantId(req)).rejects.toMatchObject({ status: 403 })
  })

  it('allows X-Tenant-ID when user belongs to that tenant or is superadmin', async () => {
    const memberReq = {
      url: 'https://app.example.com/api/items',
      headers: new Headers({ 'host': 'app.example.com', 'x-tenant-id': 'team-42' }),
      _authenticatedUser: { id: 1, teams: [{ id: 'team-42' }] },
    }
    expect(await resolveTenantId(memberReq)).toBe('team-42')

    const superReq = {
      url: 'https://app.example.com/api/items',
      headers: new Headers({ 'host': 'app.example.com', 'x-tenant-id': 'any-tenant' }),
      _authenticatedUser: { id: 2, role: 'superadmin' },
    }
    expect(await resolveTenantId(superReq)).toBe('any-tenant')
  })

  it('ignores untrusted X-Tenant-ID on unauthenticated requests', async () => {
    const req = {
      url: 'https://app.example.com/public',
      headers: new Headers({ 'host': 'app.example.com', 'x-tenant-id': 'spoofed' }),
    }
    expect(await resolveTenantId(req)).toBeNull()
  })

  it('isolates concurrent route-level tenant middleware via _contextWrappers without global Tenancy.set bleed', async () => {
    Tenancy.clear()
    const reqA: Record<string, any> = {
      url: 'https://acme.example.com/data',
      headers: new Headers({ host: 'acme.example.com' }),
    }
    const reqB: Record<string, any> = {
      url: 'https://globex.example.com/data',
      headers: new Headers({ host: 'globex.example.com' }),
    }

    await ResolveTenant.handle(reqA as any)
    await ResolveTenant.handle(reqB as any)

    // Process-global fallback must remain untouched.
    expect(Tenancy.current()).toBeNull()
    expect(Array.isArray(reqA._contextWrappers)).toBe(true)
    expect(Array.isArray(reqB._contextWrappers)).toBe(true)

    const [seenA, seenB] = await Promise.all([
      reqA._contextWrappers[0](async () => {
        await Bun.sleep(15)
        return Tenancy.current()
      }),
      reqB._contextWrappers[0](async () => {
        await Bun.sleep(5)
        return Tenancy.current()
      }),
    ])

    expect(seenA).toBe('acme')
    expect(seenB).toBe('globex')
    expect(Tenancy.current()).toBeNull()
  })

  it('guards privileged fields and enforces admin/ownership middleware on default models', () => {
    const siteDomainAttrs = (SiteDomain as any).attributes
    expect(siteDomainAttrs.verifiedAt.fillable).toBe(false)
    expect(siteDomainAttrs.verifiedAt.guarded).toBe(true)
    expect(siteDomainAttrs.sslStatus.fillable).toBe(false)
    expect(siteDomainAttrs.sslStatus.guarded).toBe(true)

    expect((MailPreference as any).traits.useApi.middleware).toContain('role:admin')
    expect((AnalyticsEvent as any).traits.useApi.middleware).toContain('role:admin')
    expect((User as any).traits.useApi.middleware).toContain('role:admin')

    expect((Cart as any).traits.useApi.routes).toEqual(['index', 'show'])
    const cartAttrs = (Cart as any).attributes
    for (const field of ['status', 'totalItems', 'subtotal', 'taxAmount', 'discountAmount', 'total', 'sessionToken']) {
      expect(cartAttrs[field].fillable).toBe(false)
      expect(cartAttrs[field].guarded).toBe(true)
    }

    expect((Card as any).ownership?.field).toBe('board_id')
    expect((Card as any).attributes.createdByUserId.guarded).toBe(true)
    expect((CardComment as any).ownership?.field).toBe('card_id')
    expect((CardComment as any).attributes.userId.guarded).toBe(true)

    const commentAttrs = (Comment as any).attributes
    for (const field of ['status', 'ipAddress', 'userAgent', 'isApproved']) {
      expect(commentAttrs[field].fillable).toBe(false)
      expect(commentAttrs[field].guarded).toBe(true)
    }
  })

  it('gates buddy admin job/schedule routes behind auth + role:admin and revokes remember cookies on logout', () => {
    const buddyRoutes = readFileSync(join(ROOT, 'routes/buddy.ts'), 'utf8')
    expect(buddyRoutes).toContain("middleware: ['auth', 'role:admin']")

    const logoutSrc = readFileSync(join(ROOT, 'storage/framework/defaults/app/Actions/Auth/LogoutAction.ts'), 'utf8')
    expect(logoutSrc).toContain('clearRememberCookie')
    expect(logoutSrc).toContain('revokePresentedRememberToken')

    const logoutAllSrc = readFileSync(join(ROOT, 'storage/framework/defaults/app/Actions/Auth/LogoutAllAction.ts'), 'utf8')
    expect(logoutAllSrc).toContain('revokeRememberTokens')
    expect(logoutAllSrc).toContain('clearRememberCookie')
    expect(logoutAllSrc).toContain('private, no-store')
  })
})
