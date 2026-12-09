/**
 * The sample `app/Gates.ts` a new app starts with (stacksjs/stacks#3607).
 * `buddy new` copies this repository's `app/`, so this file is what every
 * scaffolded app has until someone edits it.
 *
 * Its `access-admin` gate used to admit any address ending in
 * `@stacksjs.com`. Registration does not require a verified address by
 * default, so anyone could sign up with such an address and pass. It asks for
 * a role now: one of the roles the dashboard treats as admin, the role
 * `buddy seed:admins` grants among them.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Rbac, setRbacStore } from '@stacksjs/auth/rbac'

const root = join(import.meta.dir, '../..')

// Who holds what, as the RBAC store answers it.
const held = new Map<number, string[]>([
  [1, ['admin']],
  [2, ['member']],
  [4, ['owner']],
])

const ADMIN = { id: 1, email: 'ops@customer.test' }
// The address the old gate trusted, with no role at all, and with a role that is not an admin's.
const NO_ROLE = { id: 3, email: 'new.signup@stacksjs.com' }
const MEMBER = { id: 2, email: 'member@stacksjs.com' }
const OWNER = { id: 4, email: 'founder@customer.test' }

let gates: Record<string, (user: unknown, ...args: unknown[]) => unknown>

beforeAll(async () => {
  setRbacStore({
    getUserRoles: async (userId: number) => (held.get(userId) ?? []).map((name, index) => ({ id: index + 1, name, guard_name: 'web' })),
    getUserDirectPermissions: async () => [],
    getRolePermissions: async () => [],
  } as any)
  Rbac.flushCache()
  gates = (await import('../../app/Gates')).default.gates as typeof gates
})

afterAll(() => {
  setRbacStore(null as any)
  Rbac.flushCache()
})

describe('the sample app/Gates.ts', () => {
  test('access-admin refuses an account without an admin role, whatever its address', async () => {
    expect(await gates['access-admin']!(NO_ROLE)).toBe(false)
    expect(await gates['access-admin']!(MEMBER)).toBe(false)
    expect(await gates['access-admin']!(null)).toBe(false)
    // An id the store could not have given out.
    expect(await gates['access-admin']!({ id: 0, email: 'x@stacksjs.com' })).toBe(false)
  })

  test('access-admin admits an account that holds an admin role, whatever its address', async () => {
    expect(await gates['access-admin']!(ADMIN)).toBe(true)
    expect(await gates['access-admin']!(OWNER)).toBe(true)
  })

  test('edit-settings asks for the same roles', async () => {
    expect(await gates['edit-settings']!(NO_ROLE)).toBe(false)
    expect(await gates['edit-settings']!(MEMBER)).toBe(false)
    expect(await gates['edit-settings']!(ADMIN)).toBe(true)
  })

  test('no gate or example in it decides by an email address', () => {
    const source = readFileSync(join(root, 'app/Gates.ts'), 'utf8')
    expect(source).not.toContain('@stacksjs.com')
    expect(source).not.toMatch(/email\??\.endsWith\(/)
  })
})
