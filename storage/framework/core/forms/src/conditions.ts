import type { FieldConditions, FormFieldDefinition, FormFieldType, FormStep } from './types'

function toNumericOperand(value: unknown): number | null {
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : null

  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed)
      return null

    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }

  return null
}

/**
 * Evaluate one field's visibility rules against the submitted values.
 * No conditions = visible. The same function runs client-side for UX and
 * server-side for correctness - the SERVER evaluation is the one that
 * counts: a hidden required field is not required, and values submitted
 * for hidden fields are discarded, so a tampered client can neither skip
 * a required visible field nor smuggle values through a hidden one.
 */
export function evaluateConditions(conditions: FieldConditions | null | undefined, values: Readonly<Record<string, unknown>>): boolean {
  if (!conditions || conditions.rules.length === 0)
    return true

  const results = conditions.rules.map((rule) => {
    const actual = Object.hasOwn(values, rule.field) ? values[rule.field] : undefined

    switch (rule.op) {
      case 'eq': return String(actual ?? '') === String(rule.value ?? '')
      case 'neq': return String(actual ?? '') !== String(rule.value ?? '')
      case 'contains':
        return Array.isArray(actual)
          ? actual.includes(String(rule.value ?? ''))
          : String(actual ?? '').includes(String(rule.value ?? ''))
      case 'gt': {
        const left = toNumericOperand(actual)
        const right = toNumericOperand(rule.value)
        return left !== null && right !== null && left > right
      }
      case 'lt': {
        const left = toNumericOperand(actual)
        const right = toNumericOperand(rule.value)
        return left !== null && right !== null && left < right
      }
      case 'empty': return actual === undefined || actual === null || String(actual) === ''
      case 'not_empty': return actual !== undefined && actual !== null && String(actual) !== ''
      default: return false
    }
  })

  const matched = conditions.logic === 'all' ? results.every(Boolean) : results.some(Boolean)
  return conditions.action === 'show' ? matched : !matched
}

type VisibilityField = Pick<FormFieldDefinition, 'name' | 'conditions'> & { position?: number, type?: string }

/** Use the stored representation for visibility. Validation still checks the raw answer. */
export function normalizeFieldValue(type: 'section_break', value: unknown): undefined
export function normalizeFieldValue(type: 'checkbox', value: unknown): boolean | undefined
export function normalizeFieldValue(type: 'currency' | 'number' | 'rating', value: unknown): number | undefined
export function normalizeFieldValue(type: 'url' | 'time', value: unknown): string | undefined
// eslint-disable-next-line ts/no-empty-object-type
export function normalizeFieldValue(type: FormFieldType | (string & {}) | undefined, value: unknown): unknown
// eslint-disable-next-line ts/no-empty-object-type
export function normalizeFieldValue(type: FormFieldType | (string & {}) | undefined, value: unknown): unknown {
  if (value == null || (typeof value === 'string' && !value.trim()) || type === 'section_break')
    return undefined
  if (type === 'checkbox')
    return value === true || value === 'true' ? true : value === false || value === 'false' ? false : undefined
  if (type === 'currency' || type === 'number' || type === 'rating')
    return toNumericOperand(value) ?? undefined
  if (type === 'url' || type === 'time')
    return typeof value === 'string' ? value.trim() : undefined
  if (Array.isArray(value))
    return value.length && value.every(item => typeof item === 'string') ? [...value] : undefined

  return typeof value === 'object' ? undefined : value
}

/** Resolve controller visibility before using its value, independent of field order. */
export function visibleFields<T extends VisibilityField>(fields: readonly T[], values: Readonly<Record<string, unknown>>): T[] {
  return resolveVisibility(fields, [], values).fields
}

/** Step and field rules share a dependency graph. Only visible answers may control either. */
export function resolveVisibility<T extends VisibilityField>(
  fields: readonly T[],
  steps: readonly FormStep[],
  values: Readonly<Record<string, unknown>>,
): { fields: T[], steps: FormStep[] } {
  const owners = new Map<string, FormStep[]>()
  for (const step of steps) {
    for (const name of step.fields) {
      const group = owners.get(name) ?? []
      group.push(step)
      owners.set(name, group)
    }
  }
  const byName = new Map(fields.map(field => [field.name, field]))
  const visibility = new Map<string, boolean>()
  const resolving = new Set<string>()
  function matches(condition?: FieldConditions | null): boolean {
    const controllers: Record<string, unknown> = Object.create(null)

    for (const rule of condition?.rules ?? []) {
      const controller = byName.get(rule.field)
      if (controller && visible(controller) && Object.hasOwn(values, rule.field))
        controllers[rule.field] = normalizeFieldValue(controller.type, values[rule.field])
    }

    return evaluateConditions(condition, controllers)
  }
  function stepVisible(step: FormStep): boolean {
    return matches(step.condition)
  }
  const visible = (field: T): boolean => {
    if (visibility.has(field.name)) return visibility.get(field.name)!
    if (resolving.has(field.name)) throw new RangeError('Form conditions contain a cycle')

    resolving.add(field.name)
    const group = owners.get(field.name)
    const result = (!group || group.some(stepVisible)) && matches(field.conditions)
    resolving.delete(field.name)
    visibility.set(field.name, result)
    return result
  }
  return {
    fields: fields.filter(visible).sort((a, b) => (a.position ?? 0) - (b.position ?? 0)),
    steps: steps.filter(stepVisible),
  }
}
