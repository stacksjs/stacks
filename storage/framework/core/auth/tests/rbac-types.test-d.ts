import type { PermissionName, RbacGuardName, RoleName } from '../src/rbac'
import {
  assignRole,
  createPermission,
  createRole,
  hasAllPermissions,
  hasAnyRole,
  hasPermission,
  hasRole,
  syncPermissions,
  syncRolePermissions,
  syncRoles,
  withRbac,
} from '../src/rbac'

type Assert<T extends true> = T
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false

// Parameter types preserve RoleName / PermissionName / RbacGuardName (not bare string)
// eslint-disable-next-line pickier/no-unused-vars
type AssignRoleParam = Assert<Equal<Parameters<typeof assignRole>[1], RoleName>>
// eslint-disable-next-line pickier/no-unused-vars
type HasPermissionParam = Assert<Equal<Parameters<typeof hasPermission>[1], PermissionName>>
// eslint-disable-next-line pickier/no-unused-vars
type CreateRoleGuardParam = Assert<Equal<Exclude<Parameters<typeof createRole>[1], undefined>, RbacGuardName>>

export async function typedRbacChecks(): Promise<void> {
  const roles = ['admin', 'editor'] as const
  const perms = ['posts.create', 'posts.delete'] as const

  await createRole('admin', 'web')
  await createPermission('posts.create', 'api')
  await assignRole(1, 'admin', { guardName: 'api', tenantId: 42 })
  await syncRoles(1, roles, 'web')
  await hasRole(1, 'admin', 'admin')
  await hasAnyRole(1, roles, 'web')
  await hasAllPermissions(1, perms, { guardName: 'web' })
  await syncPermissions(1, perms, 'web')
  await syncRolePermissions('admin', perms, 'web')

  const user = withRbac({ id: 1, name: 'Ada' })
  await user.hasAnyRole(roles, 'api')
  await user.syncPermissions(perms, 'web')
}
