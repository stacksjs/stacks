import { describe, expect, it } from 'bun:test'
import {
  buildReadColumnMap,
  describeUnscopedReadModels,
  FRAMEWORK_SECRET_COLUMNS,
  hiddenFieldsForModel,
  shouldSkipUnscopedReadRoute,
  stripHidden,
} from '../src/auto-crud'

describe('auto-crud secret stripping & read scoping hardening', () => {
  it('always includes framework-managed auth secret columns even when undeclared on the model', () => {
    const fields = hiddenFieldsForModel({
      attributes: {
        name: { fillable: true },
        email: { fillable: true },
        apiToken: { hidden: true },
      },
    })

    for (const secretCol of FRAMEWORK_SECRET_COLUMNS) {
      expect(fields).toContain(secretCol)
    }
    expect(fields).toContain('apiToken')

    const sanitized = stripHidden({
      id: 1,
      name: 'Ada',
      email: 'ada@example.com',
      password: 'hashed-password',
      password_hash: 'hashed-status-password',
      two_factor_secret: 'sealed:v1:abc',
      two_factor_recovery_codes: '["code1"]',
      remember_token: 'tok',
      api_token: 'secret',
    }, fields)

    expect(sanitized).toEqual({
      id: 1,
      name: 'Ada',
      email: 'ada@example.com',
    })
  })

  it('removes framework secret columns from the read-column filter/sort allowlist', () => {
    const hidden = hiddenFieldsForModel({
      attributes: {
        name: { fillable: true },
        twoFactorSecret: { fillable: false },
      },
    })
    const map = buildReadColumnMap({
      name: { fillable: true },
      twoFactorSecret: { fillable: false },
    }, hidden)

    expect(map.has('name')).toBe(true)
    expect(map.has('twoFactorSecret')).toBe(false)
    expect(map.has('two_factor_secret')).toBe(false)
    expect(map.has('password')).toBe(false)
    expect(map.has('password_hash')).toBe(false)
  })

  it('withholds unscoped auth-gated read routes under deny policy', () => {
    expect(shouldSkipUnscopedReadRoute({
      rowScoped: false,
      declaredUnscoped: false,
      rowScopingPolicy: 'deny',
      middleware: ['auth'],
    })).toBe(true)

    // Explicit opt-out (`ownership: false`) stays registered
    expect(shouldSkipUnscopedReadRoute({
      rowScoped: false,
      declaredUnscoped: true,
      rowScopingPolicy: 'deny',
      middleware: ['auth'],
    })).toBe(false)

    // Public catalog (`middleware: []`) stays registered
    expect(shouldSkipUnscopedReadRoute({
      rowScoped: false,
      declaredUnscoped: false,
      rowScopingPolicy: 'deny',
      middleware: [],
    })).toBe(false)

    // Role/admin gated models stay registered
    expect(shouldSkipUnscopedReadRoute({
      rowScoped: false,
      declaredUnscoped: false,
      rowScopingPolicy: 'deny',
      middleware: ['auth', 'role:admin'],
    })).toBe(false)

    // Row-scoped models stay registered
    expect(shouldSkipUnscopedReadRoute({
      rowScoped: true,
      declaredUnscoped: false,
      rowScopingPolicy: 'deny',
      middleware: ['auth'],
    })).toBe(false)

    // Explicit `warn` policy keeps routes registered
    expect(shouldSkipUnscopedReadRoute({
      rowScoped: false,
      declaredUnscoped: false,
      rowScopingPolicy: 'warn',
      middleware: ['auth'],
    })).toBe(false)
  })

  it('formats a clear startup warning for unscoped read models', () => {
    expect(describeUnscopedReadModels([], 'deny')).toBeNull()
    const denyMsg = describeUnscopedReadModels(['Incident', 'HeartbeatMonitor'], 'deny')
    expect(denyMsg).toContain('NOT registering unscoped index/show for 2 model(s)')
    expect(denyMsg).toContain('HeartbeatMonitor, Incident')

    const warnMsg = describeUnscopedReadModels(['Incident'], 'warn')
    expect(warnMsg).toContain('1 model(s) publish auth-gated index/show routes')
  })
})
