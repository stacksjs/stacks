import type {
  FeatureResolver,
  FeatureRuleCondition,
  FeatureRuleOperators,
  FeatureTargetingInput,
  FeatureTargetingOptions,
  FeatureTargetingRule,
  FeatureValue,
} from './types'

function assertPercentage(value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 100)
    throw new RangeError(`Percentage must be between 0 and 100. Received ${value}.`)
}

/**
 * Stable FNV-1a hash, finished with MurmurHash3's 32-bit finalizer and
 * normalized to the half-open range [0, 100).
 *
 * The bucket is read from the top bits, and FNV-1a alone hardly moves them
 * when only the last bytes differ, which is how consecutive scope keys
 * (`model:User:11`, `model:User:12`) differ. Users 11 to 19 landed within 5%
 * of each other, so a rollout reached people in runs, and 10% of users 1 to
 * 100 was none of them. The finalizer spreads every input bit over the
 * whole hash. A value already resolved for a scope is stored and kept.
 */
export function featureBucket(input: string): number {
  const bytes = new TextEncoder().encode(input)
  let hash = 0x811C9DC5
  for (const byte of bytes) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193)
  }
  hash ^= hash >>> 16
  hash = Math.imul(hash, 0x85EBCA6B)
  hash ^= hash >>> 13
  hash = Math.imul(hash, 0xC2B2AE35)
  hash ^= hash >>> 16
  return (hash >>> 0) / 0x100000000 * 100
}

/** Deterministically activate a percentage of scopes for a flag. */
export function percentage(percent: number): FeatureResolver {
  assertPercentage(percent)
  return (_scope, context) => featureBucket(`${context.name}\0${context.scopeKey}`) < percent
}

/** Deterministically assign every scope to one weighted variant. */
export function variants<const Name extends string>(weights: Record<Name, number>): FeatureResolver<unknown> {
  const entries = Object.entries(weights) as Array<[Name, number]>
  // Reading the last entry up front rather than indexing again in the resolver
  // lets the non-empty invariant carry to the fallback return below, which
  // otherwise cannot be proven to be defined.
  const lastEntry = entries[entries.length - 1]
  if (!lastEntry) throw new RangeError('At least one feature variant is required.')
  let total = 0
  for (const [name, weight] of entries) {
    if (!Number.isFinite(weight) || weight <= 0)
      throw new RangeError(`Variant '${name}' must have a positive, finite weight.`)
    total += weight
  }

  return (_scope, context) => {
    const target = featureBucket(`${context.name}\0${context.scopeKey}`) / 100 * total
    let cursor = 0
    for (const [name, weight] of entries) {
      cursor += weight
      if (target < cursor) return name
    }
    // Only reachable when float rounding puts `target` exactly at `total`.
    return lastEntry[0]
  }
}

const RULE_OPERATOR_KEYS = new Set<keyof FeatureRuleOperators>([
  'eq',
  'neq',
  'in',
  'notIn',
  'startsWith',
  'endsWith',
  'contains',
  'gt',
  'gte',
  'lt',
  'lte',
  'matches',
])

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])

function readScopeAttribute(scope: unknown, path: string): unknown {
  if (scope === null || scope === undefined || typeof scope !== 'object')
    return undefined
  const segments = path.split('.')
  let current: unknown = scope
  for (const segment of segments) {
    if (!segment || FORBIDDEN_PATH_SEGMENTS.has(segment))
      return undefined
    if (current === null || current === undefined || typeof current !== 'object')
      return undefined
    if (!Object.hasOwn(current, segment))
      return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

function isRuleOperators(value: unknown): value is FeatureRuleOperators {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return false
  const keys = Object.keys(value as Record<string, unknown>)
  return keys.length > 0 && keys.every(k => RULE_OPERATOR_KEYS.has(k as keyof FeatureRuleOperators))
}

function isTargetingRule(input: FeatureTargetingInput): input is FeatureTargetingRule {
  return typeof input === 'object'
    && input !== null
    && Object.hasOwn(input, 'when')
    && typeof (input as FeatureTargetingRule).when === 'object'
    && (input as FeatureTargetingRule).when !== null
}

function evaluateOperators(actual: unknown, ops: FeatureRuleOperators): boolean {
  if (Object.hasOwn(ops, 'eq') && actual !== ops.eq)
    return false
  if (Object.hasOwn(ops, 'neq') && actual === ops.neq)
    return false
  if (Object.hasOwn(ops, 'in')) {
    if (!Array.isArray(ops.in) || !ops.in.includes(actual))
      return false
  }
  if (Object.hasOwn(ops, 'notIn')) {
    if (!Array.isArray(ops.notIn) || ops.notIn.includes(actual))
      return false
  }
  if (Object.hasOwn(ops, 'startsWith')) {
    if (typeof actual !== 'string' || typeof ops.startsWith !== 'string' || !actual.startsWith(ops.startsWith))
      return false
  }
  if (Object.hasOwn(ops, 'endsWith')) {
    if (typeof actual !== 'string' || typeof ops.endsWith !== 'string' || !actual.endsWith(ops.endsWith))
      return false
  }
  if (Object.hasOwn(ops, 'contains')) {
    if (typeof actual === 'string' && typeof ops.contains === 'string') {
      if (!actual.includes(ops.contains)) return false
    }
    else if (Array.isArray(actual)) {
      if (!actual.includes(ops.contains)) return false
    }
    else {
      return false
    }
  }
  if (Object.hasOwn(ops, 'gt')) {
    if (typeof actual !== 'number' || !Number.isFinite(actual) || typeof ops.gt !== 'number' || !(actual > ops.gt))
      return false
  }
  if (Object.hasOwn(ops, 'gte')) {
    if (typeof actual !== 'number' || !Number.isFinite(actual) || typeof ops.gte !== 'number' || !(actual >= ops.gte))
      return false
  }
  if (Object.hasOwn(ops, 'lt')) {
    if (typeof actual !== 'number' || !Number.isFinite(actual) || typeof ops.lt !== 'number' || !(actual < ops.lt))
      return false
  }
  if (Object.hasOwn(ops, 'lte')) {
    if (typeof actual !== 'number' || !Number.isFinite(actual) || typeof ops.lte !== 'number' || !(actual <= ops.lte))
      return false
  }
  if (Object.hasOwn(ops, 'matches')) {
    if (typeof actual !== 'string')
      return false
    const pattern = ops.matches
    if (pattern instanceof RegExp) {
      pattern.lastIndex = 0
      if (!pattern.test(actual)) return false
    }
    else if (typeof pattern === 'string') {
      try {
        if (!new RegExp(pattern).test(actual)) return false
      }
      catch {
        return false
      }
    }
    else {
      return false
    }
  }
  return true
}

function evaluateCondition(scope: unknown, condition: FeatureRuleCondition): boolean {
  if ('all' in condition && Array.isArray(condition.all)) {
    return condition.all.every(sub => evaluateCondition(scope, sub))
  }
  if ('any' in condition && Array.isArray(condition.any)) {
    return condition.any.some(sub => evaluateCondition(scope, sub))
  }

  const entries = Object.entries(condition)
  if (entries.length === 0)
    return true

  for (const [attribute, matcher] of entries) {
    const actual = readScopeAttribute(scope, attribute)
    if (isRuleOperators(matcher)) {
      if (!evaluateOperators(actual, matcher))
        return false
    }
    else if (actual !== matcher) {
      return false
    }
  }
  return true
}

/** Combine multiple targeting conditions with logical AND. */
export function all(...conditions: FeatureRuleCondition[]): { all: readonly FeatureRuleCondition[] } {
  return { all: conditions }
}

/** Combine multiple targeting conditions with logical OR. */
export function any(...conditions: FeatureRuleCondition[]): { any: readonly FeatureRuleCondition[] } {
  return { any: conditions }
}

/**
 * Declarative attribute-targeting rule strategy.
 *
 * Evaluates one or more conditions or `{ when, value?, percentage? }` rules
 * against scope attributes (supports dotted paths and `eq`, `neq`, `in`,
 * `notIn`, `startsWith`, `endsWith`, `contains`, `gt`, `gte`, `lt`, `lte`,
 * `matches`, `all(...)`, `any(...)`). Optionally falls back to a deterministic
 * percentage rollout when no rule matches.
 */
export function target(
  ruleOrRules: FeatureTargetingInput | readonly FeatureTargetingInput[],
  options?: FeatureTargetingOptions | number,
): FeatureResolver {
  const normalizedOptions: FeatureTargetingOptions = typeof options === 'number'
    ? { fallbackPercentage: options }
    : (options ?? {})

  if (normalizedOptions.fallbackPercentage !== undefined) {
    assertPercentage(normalizedOptions.fallbackPercentage)
  }

  const list: readonly FeatureTargetingInput[] = Array.isArray(ruleOrRules)
    ? ruleOrRules
    : [ruleOrRules as FeatureTargetingInput]

  const compiled = list.map((entry): {
    when: FeatureRuleCondition
    value: FeatureValue
    rollout?: number
  } => {
    if (isTargetingRule(entry)) {
      const pct = entry.percentage ?? entry.rollout
      if (pct !== undefined) assertPercentage(pct)
      return {
        when: entry.when,
        value: entry.value ?? normalizedOptions.matchValue ?? true,
        rollout: pct,
      }
    }
    return {
      when: entry,
      value: normalizedOptions.matchValue ?? true,
    }
  })

  const fallbackValue: FeatureValue = normalizedOptions.fallbackValue ?? false
  const matchValue: FeatureValue = normalizedOptions.matchValue ?? true

  return (scope, context) => {
    for (const rule of compiled) {
      if (!evaluateCondition(scope, rule.when))
        continue
      if (rule.rollout !== undefined) {
        return featureBucket(`${context.name}\0${context.scopeKey}`) < rule.rollout
          ? rule.value
          : fallbackValue
      }
      return rule.value
    }

    if (normalizedOptions.fallbackPercentage !== undefined) {
      return featureBucket(`${context.name}\0${context.scopeKey}`) < normalizedOptions.fallbackPercentage
        ? matchValue
        : fallbackValue
    }

    return fallbackValue
  }
}

/** Alias for {@link target} for expressive rule-based flag definitions. */
export function rules(
  ruleOrRules: FeatureTargetingInput | readonly FeatureTargetingInput[],
  options?: FeatureTargetingOptions | number,
): FeatureResolver {
  return target(ruleOrRules, options)
}
