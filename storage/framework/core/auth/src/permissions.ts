export type RolePermissionMap<TRole extends string, TPermission extends string> = Record<TRole, readonly TPermission[]>

/**
 * Match a granted permission pattern against a required permission name.
 *
 * Supports:
 * - Exact matches: `matchesPermission('posts.edit', 'posts.edit') === true`
 * - Global wildcard: `matchesPermission('*', 'anything.here') === true`
 * - Prefix wildcards: `matchesPermission('posts.*', 'posts.edit') === true`,
 *   `matchesPermission('posts.*', 'posts.comments.delete') === true`,
 *   `matchesPermission('admin.users.*', 'admin.users.ban') === true`,
 *   `matchesPermission('posts:*', 'posts:edit') === true`
 * - Single-segment wildcards: `matchesPermission('*.read', 'posts.read') === true`
 *
 * Rejects prefix collisions (`'posts.*'` never matches `'posts'` or `'posts2.edit'`).
 */
export function matchesPermission(granted: string, required: string): boolean {
  if (!granted || !required)
    return false
  if (granted === '*')
    return true
  if (granted === required)
    return true
  if (!granted.includes('*'))
    return false

  // Fast path for trailing prefix wildcards (`posts.*`, `admin.users.*`, `posts:*`)
  if ((granted.endsWith('.*') || granted.endsWith(':*')) && !granted.slice(0, -1).includes('*')) {
    const sep = granted[granted.length - 2]!
    const prefix = granted.slice(0, -1)
    if (!required.startsWith(prefix) || required.length <= prefix.length)
      return false

    return !required.slice(prefix.length).split(sep).some(seg => seg.length === 0)
  }

  // Segment-by-segment matching for inner/leading wildcards (`*.read`, `admin.*.edit`, `admin:*:read`)
  const separator = granted.includes('.') ? '.' : granted.includes(':') ? ':' : null
  if (!separator)
    return false

  const grantedParts = granted.split(separator)
  const requiredParts = required.split(separator)

  if (grantedParts.length === 0 || requiredParts.length < grantedParts.length)
    return false

  const endsWithWildcard = grantedParts[grantedParts.length - 1] === '*'
  if (!endsWithWildcard && requiredParts.length !== grantedParts.length)
    return false

  for (let i = 0; i < grantedParts.length; i++) {
    const pattern = grantedParts[i]!
    const segment = requiredParts[i]!

    if (pattern === '*') {
      if (!segment)
        return false
      continue
    }

    if (pattern !== segment)
      return false
  }

  // When trailing wildcard matched >= 1 extra segment, ensure none of the trailing segments are empty
  if (endsWithWildcard) {
    for (let i = grantedParts.length; i < requiredParts.length; i++) {
      if (!requiredParts[i])
        return false
    }
  }

  return true
}

export interface RolePermissions<TRole extends string, TPermission extends string> {
  /** True when the role is granted the requested permission (supports wildcards). */
  roleCan: (role: TRole | null | undefined, permission: TPermission | (string & {})) => boolean
  /** True when the subject's role is granted the requested permission (supports wildcards). */
  can: (subject: { role: TRole } | null | undefined, permission: TPermission | (string & {})) => boolean
  /** True when the subject is granted at least one requested permission (supports wildcards). */
  canAny: (subject: { role: TRole } | null | undefined, permissions: readonly (TPermission | (string & {}))[]) => boolean
  /** True when the subject is granted every requested permission (supports wildcards). */
  canAll: (subject: { role: TRole } | null | undefined, permissions: readonly (TPermission | (string & {}))[]) => boolean
  /** Every permission granted to the role. */
  forRole: (role: TRole | null | undefined) => readonly TPermission[]
}

/**
 * Define a typed, deterministic role-to-permission resolver.
 *
 * This complements the database-backed `Rbac` facade for applications whose
 * role grants live in source control, or whose tenant membership is the
 * authorization subject rather than the authenticated user record itself.
 */
export function defineRolePermissions<const TRole extends string, const TPermission extends string>(
  grants: RolePermissionMap<TRole, TPermission>,
): RolePermissions<TRole, TPermission> {
  const frozenGrants = Object.create(null) as RolePermissionMap<TRole, TPermission>

  for (const [role, permissions] of Object.entries(grants)) {
    frozenGrants[role as TRole] = Object.freeze([...(permissions as readonly TPermission[])])
  }

  const forRole = (role: TRole | null | undefined): readonly TPermission[] =>
    role && Object.hasOwn(frozenGrants, role) ? frozenGrants[role] : []
  const roleCan = (role: TRole | null | undefined, permission: TPermission | (string & {})): boolean =>
    forRole(role).some(granted => matchesPermission(granted, permission))
  const can = (subject: { role: TRole } | null | undefined, permission: TPermission | (string & {})): boolean =>
    roleCan(subject?.role, permission)
  const canAny = (subject: { role: TRole } | null | undefined, permissions: readonly (TPermission | (string & {}))[]): boolean =>
    permissions.some(permission => can(subject, permission))
  const canAll = (subject: { role: TRole } | null | undefined, permissions: readonly (TPermission | (string & {}))[]): boolean =>
    permissions.length > 0 && permissions.every(permission => can(subject, permission))

  return Object.freeze({ roleCan, can, canAny, canAll, forRole })
}
