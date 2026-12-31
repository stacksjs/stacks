import type { FeatureValue } from './types'
import { InvalidFeatureValueError } from './errors'
import { normalizeFeatureValue } from './value'

/**
 * How an operator's decision is stored, as distinct from a value a definition
 * resolved.
 *
 * A resolved value is stored as it is, so a definition's first answer for a
 * scope is kept. A decision someone made (`activate`, `deactivate`, a
 * rollout) is stored wrapped, `{ "$feature": { value, expiresAt } }`, so the
 * manager can tell the two apart: a decision outranks a rollout, a rollout
 * outranks a resolved value, and a decision with an expiry lapses on its date.
 * Rows written before decisions were wrapped read as resolved values.
 */
export const ASSIGNMENT_KEY = '$feature'

/**
 * The scope key a flag's rollout is stored under. `featureScopeKey` never
 * starts a key with `$`, and the manager refuses a custom resolver's key equal
 * to it. Plain text, since Postgres refuses a NUL byte in a text column.
 */
export const ROLLOUT_SCOPE = '$rollout'

export interface FeatureAssignmentPayload {
  value: FeatureValue
  expiresAt: string | null
  percentage?: number
  [key: string]: FeatureValue | undefined
}

export interface FeatureAssignmentEnvelope {
  [ASSIGNMENT_KEY]: FeatureAssignmentPayload
}

export type StoredFeature
  = | {
      value: FeatureValue
      /** An operator's decision rather than a definition's answer. */
      assigned: true
      /** Epoch milliseconds the decision lapses at, or null for never. */
      expiresAt: number | null
      /** The share of scopes [0, 100] a rollout reaches; set on rollout rows only. */
      percentage?: number
    }
    | {
      value: FeatureValue
      /** Value resolved by the feature definition. */
      assigned: false
      expiresAt: null
      percentage?: undefined
    }

function isRecord(value: unknown): value is Record<string, FeatureValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** True when `value` has the stored shape of a decision rather than a plain value. */
export function isAssignmentEnvelope(value: unknown): value is FeatureAssignmentEnvelope {
  if (!isRecord(value)) return false

  const keys = Object.keys(value)
  return keys.length === 1 && keys[0] === ASSIGNMENT_KEY && isRecord(value[ASSIGNMENT_KEY]) && 'value' in (value[ASSIGNMENT_KEY] as object)
}

/**
 * Refuse a flag value that would be read back as a decision. Only an object
 * whose sole key is `$feature` is refused; any other shape is a plain value.
 */
export function assertPlainFeatureValue(name: string, value: FeatureValue): FeatureValue {
  if (isAssignmentEnvelope(value))
    throw new InvalidFeatureValueError(`Feature '${name}' cannot take an object whose only key is '${ASSIGNMENT_KEY}': that shape marks a stored decision.`)

  return value
}

/** A date an assignment or rollout lapses at, as epoch milliseconds; it must lie ahead of `now`. */
// eslint-disable-next-line pickier/no-unused-vars
export function expiryTime(raw: null | undefined, now: number): null
// eslint-disable-next-line pickier/no-unused-vars
export function expiryTime(raw: Date | string | number, now: number): number
// eslint-disable-next-line pickier/no-unused-vars
export function expiryTime(raw: Date | string | number | null | undefined, now: number): number | null

export function expiryTime(raw: Date | string | number | null | undefined, now: number): number | null {
  if (raw === null || raw === undefined) return null

  const time = raw instanceof Date ? raw.getTime() : typeof raw === 'number' ? raw : Date.parse(raw)
  if (!Number.isFinite(time))
    throw new RangeError(`expiresAt must be a valid date. Received ${String(raw)}.`)
  if (time <= now)
    throw new RangeError('expiresAt must be in the future.')

  return time
}

export function encodeAssignment(value: FeatureValue, expiresAt: number | null, percentage?: number): FeatureValue {
  const inner: Record<string, FeatureValue> = {
    value: normalizeFeatureValue(value),
    expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(),
  }
  if (percentage !== undefined) inner.percentage = percentage
  return { [ASSIGNMENT_KEY]: inner }
}

export function decodeStored(raw: FeatureValue): StoredFeature {
  if (isAssignmentEnvelope(raw)) {
    const inner = raw[ASSIGNMENT_KEY]
    const expires = typeof inner.expiresAt === 'string' ? Date.parse(inner.expiresAt) : Number.NaN
    const record: Extract<StoredFeature, { assigned: true }> = {
      value: normalizeFeatureValue(inner.value ?? null),
      assigned: true,
      expiresAt: Number.isFinite(expires) ? expires : null,
    }
    if (typeof inner.percentage === 'number' && Number.isFinite(inner.percentage))
      record.percentage = Math.min(Math.max(inner.percentage, 0), 100)
    return record
  }

  return { value: normalizeFeatureValue(raw), assigned: false, expiresAt: null }
}

export function hasLapsed(record: StoredFeature, now: number): boolean {
  return record.expiresAt !== null && record.expiresAt <= now
}
