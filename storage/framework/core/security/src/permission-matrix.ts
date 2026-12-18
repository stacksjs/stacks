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
  if (pattern === '*' || pattern === action) return true
  if (pattern.endsWith(':*')) {
    const prefix = pattern.slice(0, -1)
    return action.startsWith(prefix)
  }
  return false
}

export function compilePermissionMatrix(specs: readonly RolePermissionSpec[]): CompiledPermissionMatrix {
  const roles: Record<string, { allow: string[], deny: string[] }> = {}
  for (const spec of specs) {
    roles[spec.role] = {
      allow: [...spec.allow],
      deny: [...(spec.deny ?? [])],
    }
  }
  return { roles }
}

export function evaluatePermissionMatrix(
  matrix: CompiledPermissionMatrix,
  assignedRoles: readonly string[],
  action: string,
): PermissionDecision {
  // Explicit deny always wins across all assigned roles
  for (const role of assignedRoles) {
    const entry = matrix.roles[role]
    if (!entry) continue
    for (const rule of entry.deny) {
      if (matchesPattern(rule, action)) {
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
    const entry = matrix.roles[role]
    if (!entry) continue
    for (const rule of entry.allow) {
      if (matchesPattern(rule, action)) {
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
    reason: `No assigned role permits action "${action}" (default deny)`,
  }
}
