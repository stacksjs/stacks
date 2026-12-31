/**
 * Declarative RBAC Permission Matrix Compiler & Evaluator.
 *
 * Compiles static role-to-action allow/deny rules with wildcard namespace
 * matching (`security:*`, `*`) and explicit deny-override precedence.
 */

export interface RolePermissionSpec {
  role: string
  allow: readonly string[]
  deny?: readonly string[]
}

export interface CompiledPermissionMatrix {
  roles: Record<string, { allow: string[], deny: string[] }>
}

export interface PermissionDecision {
  allowed: boolean
  matchedRole?: string
  matchedRule?: string
  reason: string
}

function matchesPattern(pattern: string, action: string): boolean {
  if (!action || !pattern) return false
  if (pattern === '*' || pattern === action) return true

  if (pattern.endsWith(':*')) {
    const prefix = pattern.slice(0, -1)
    return action.startsWith(prefix) && action.length > prefix.length
  }

  return false
}

export function compilePermissionMatrix(specs: readonly RolePermissionSpec[]): CompiledPermissionMatrix {
  const roles = Object.create(null) as Record<string, { allow: string[], deny: string[] }>

  for (const spec of specs) {
    if (!spec || typeof spec.role !== 'string' || !spec.role.trim()) continue

    const existing = Object.hasOwn(roles, spec.role) ? roles[spec.role] : undefined

    if (existing) {
      for (const a of spec.allow) {
        if (!existing.allow.includes(a)) existing.allow.push(a)
      }

      for (const d of (spec.deny ?? [])) {
        if (!existing.deny.includes(d)) existing.deny.push(d)
      }
    }
    else {
      roles[spec.role] = {
        allow: [...spec.allow],
        deny: [...(spec.deny ?? [])],
      }
    }
  }

  return { roles }
}

export function evaluatePermissionMatrix(
  matrix: CompiledPermissionMatrix,
  assignedRoles: readonly string[],
  action: string,
): PermissionDecision {
  const cleanAction = typeof action === 'string' ? action.trim() : ''
  if (!cleanAction) {
    return {
      allowed: false,
      reason: 'Action must be a non-empty string (default deny)',
    }
  }

  // Explicit deny always wins across all assigned roles
  for (const role of assignedRoles) {
    if (typeof role !== 'string' || !Object.hasOwn(matrix.roles, role)) continue

    const entry = matrix.roles[role]
    if (!entry) continue

    for (const rule of entry.deny) {
      if (matchesPattern(rule, cleanAction)) {
        return {
          allowed: false,
          matchedRole: role,
          matchedRule: rule,
          reason: `Explicitly denied by role "${role}" rule "${rule}"`,
        }
      }
    }
  }

  for (const role of assignedRoles) {
    if (typeof role !== 'string' || !Object.hasOwn(matrix.roles, role)) continue

    const entry = matrix.roles[role]
    if (!entry) continue

    for (const rule of entry.allow) {
      if (matchesPattern(rule, cleanAction)) {
        return {
          allowed: true,
          matchedRole: role,
          matchedRule: rule,
          reason: `Allowed by role "${role}" rule "${rule}"`,
        }
      }
    }
  }

  return {
    allowed: false,
    reason: `No assigned role permits action "${cleanAction}" (default deny)`,
  }
}
