export interface AbacContext {
  subject: Record<string, unknown>
  resource: Record<string, unknown>
  action: string
  environment?: Record<string, unknown>
}

export interface AbacRule {
  id: string
  effect: 'allow' | 'deny'
  actions: string[]
  description?: string
  condition: (ctx: AbacContext) => boolean
}

export interface AbacDecision {
  allowed: boolean
  effect: 'allow' | 'deny'
  matchedRuleId: string | null
  evaluatedRuleCount: number
  reason: string
}

/**
 * Explicit-deny-wins Attribute-Based Access Control (ABAC) evaluator.
 * Any matching `deny` rule immediately overrides all `allow` rules; default is `deny`.
 */
export function evaluateAbacPolicy(context: AbacContext, rules: readonly AbacRule[]): AbacDecision {
  let firstAllow: AbacRule | null = null
  let evaluated = 0

  for (const rule of rules) {
    if (!rule.actions.includes('*') && !rule.actions.includes(context.action)) {
      continue
    }

    evaluated += 1
    let matched = false

    try {
      matched = Boolean(rule.condition(context))
    }
    catch {
      // Explicit deny rules must fail closed when their condition throws.
      if (rule.effect === 'deny') {
        return {
          allowed: false,
          effect: 'deny',
          matchedRuleId: rule.id,
          evaluatedRuleCount: evaluated,
          reason: rule.description ?? `Deny rule ${rule.id} evaluation failed closed.`,
        }
      }

      matched = false
    }

    if (!matched) continue

    if (rule.effect === 'deny') {
      return {
        allowed: false,
        effect: 'deny',
        matchedRuleId: rule.id,
        evaluatedRuleCount: evaluated,
        reason: rule.description ?? `Explicitly denied by ABAC rule ${rule.id}`,
      }
    }

    if (!firstAllow) {
      firstAllow = rule
    }
  }

  if (firstAllow) {
    return {
      allowed: true,
      effect: 'allow',
      matchedRuleId: firstAllow.id,
      evaluatedRuleCount: evaluated,
      reason: firstAllow.description ?? `Allowed by ABAC rule ${firstAllow.id}`,
    }
  }

  return {
    allowed: false,
    effect: 'deny',
    matchedRuleId: null,
    evaluatedRuleCount: evaluated,
    reason: 'Default deny: no matching ABAC allow rule satisfied.',
  }
}
