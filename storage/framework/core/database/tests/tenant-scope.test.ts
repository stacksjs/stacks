import { describe, expect, test } from 'bun:test'
import { assertTenantAccess, resolveScopedTenantId } from '../src/tenant-scope'

describe('tenant-scope helpers', () => {
  test('resolves explicit owned tenant ID and rejects cross-tenant IDs', () => {
    expect(resolveScopedTenantId([10, 20], 20)).toBe(20)
    expect(resolveScopedTenantId([10, 20], undefined)).toBe(10)
    expect(resolveScopedTenantId([10, 20], 99)).toBe(10)
    expect(resolveScopedTenantId([10, 20], 99, { strict: true })).toBeNull()
    expect(resolveScopedTenantId([], 10)).toBeNull()
    expect(assertTenantAccess([10, 20], 20)).toBe(20)
    expect(() => assertTenantAccess([10, 20], 99)).toThrow()
  })
})
