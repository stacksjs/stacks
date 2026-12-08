import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { modelCreateFields, prepareModelFields, PROTECTED_COLUMNS } from '../../storage/framework/defaults/app/Actions/Dashboard/Models/model-write'
import { hiddenModelColumns, SENSITIVE_MODEL_COLUMNS } from '../../storage/framework/defaults/resources/functions/dashboard/model-columns'

const ROOT = join(import.meta.dir, '../..')

describe('Phase 1c: RBAC admin join, ORM belongsTo mass-assignment, and secret columns', () => {
  it('blocks non-fillable and hidden belongsTo foreign keys from generic model writes', () => {
    const Model = {
      name: 'Invoice',
      table: 'invoices',
      belongsTo: ['User', 'Organization'],
      attributes: {
        title: { fillable: true },
        userId: { fillable: false },
        organizationId: { fillable: true, hidden: true },
      },
    }

    const fields = modelCreateFields(Model)
    expect(fields.map(f => f.name)).toEqual(['title'])

    const prepared = prepareModelFields(Model, {
      title: 'April Invoice',
      userId: 99,
      organizationId: 42,
    }, false)
    expect(prepared.errors).toEqual({})
    expect(prepared.data).toEqual({ title: 'April Invoice' })
    expect('userId' in prepared.data).toBe(false)
    expect('organizationId' in prepared.data).toBe(false)
  })

  it('still allows relation-only belongsTo foreign keys when not explicitly restricted', () => {
    const Model = {
      name: 'Comment',
      table: 'comments',
      belongsTo: ['Post'],
      attributes: {
        body: { fillable: true },
      },
    }

    const fields = modelCreateFields(Model)
    expect(fields.map(f => f.name)).toContain('postId')
  })

  it('protects all canonical sensitive columns and handles digit-boundary camelCase hidden fields', () => {
    for (const column of SENSITIVE_MODEL_COLUMNS) {
      expect(PROTECTED_COLUMNS.has(column)).toBe(true)
    }
    expect(PROTECTED_COLUMNS.has('deleted_at')).toBe(true)
    expect(PROTECTED_COLUMNS.has('password_hash')).toBe(true)
    expect(PROTECTED_COLUMNS.has('two_factor_recovery_codes')).toBe(true)
    expect(PROTECTED_COLUMNS.has('webhook_secret')).toBe(true)

    const hidden = hiddenModelColumns({
      attributes: {
        oauth2Secret: { hidden: true },
        sha256Hash: { hidden: true },
        apiV2Key: { hidden: true },
        visibleName: { hidden: false },
      },
    })
    expect(hidden.has('oauth2_secret')).toBe(true)
    expect(hidden.has('sha256_hash')).toBe(true)
    expect(hidden.has('api_v2_key')).toBe(true)
    expect(hidden.has('visible_name')).toBe(false)
  })

  it('UserRolesSyncAction uses 4-arg innerJoin with users join, lock/post-check, and bounded role arrays', () => {
    const userRolesSource = readFileSync(
      join(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Rbac/UserRolesSyncAction.ts'),
      'utf8',
    )
    expect(userRolesSource).toContain(".innerJoin('roles', 'roles.id', '=', 'user_roles.role_id')")
    expect(userRolesSource).toContain(".innerJoin('users', 'users.id', '=', 'user_roles.user_id')")
    expect(userRolesSource).toContain('MAX_ROLES_PER_SYNC')
    expect(userRolesSource).toContain('withAdminSyncLock')

    const rolePermsSource = readFileSync(
      join(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Rbac/RolePermissionsSyncAction.ts'),
      'utf8',
    )
    expect(rolePermsSource).toContain('body.permissions.length > 500')
  })
})
