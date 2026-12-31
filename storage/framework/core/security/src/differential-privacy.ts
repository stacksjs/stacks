import { randomBytes } from 'node:crypto'

export interface KAnonymityBucketInput {
  bucketKey: string
  distinctContributorCount: number
  aggregateValue: number
}

export interface KAnonymityBucketOutput {
  bucketKey: string
  suppressed: boolean
  contributorCount: number | null
  value: number | null
}

function uniformOpenInterval(): number {
  // Cryptographically random u in (-0.5, 0.5) avoiding exact 0/+-0.5
  const rand = randomBytes(4).readUInt32BE(0) / 0x1_0000_0000
  const clamped = Math.min(0.999999, Math.max(0.000001, rand))
  return clamped - 0.5
}

/**
 * Adds calibrated Laplace(0, sensitivity / epsilon) noise for epsilon-differential privacy.
 */
export function addLaplaceNoise(
  trueValue: number,
  sensitivity: number,
  epsilon: number,
  deterministicU?: number,
): number {
  if (!Number.isFinite(trueValue)) {
    throw new RangeError('Differential privacy requires a finite trueValue')
  }

  if (!Number.isFinite(epsilon) || !Number.isFinite(sensitivity) || epsilon <= 0 || sensitivity < 0) {
    throw new RangeError('Differential privacy requires finite epsilon > 0 and sensitivity >= 0')
  }

  if (deterministicU !== undefined && !Number.isFinite(deterministicU)) {
    throw new RangeError('Differential privacy deterministicU must be finite')
  }

  const scale = sensitivity / epsilon
  const u = deterministicU !== undefined ? Math.max(-0.499999, Math.min(0.499999, deterministicU)) : uniformOpenInterval()
  const noise = -scale * Math.sign(u) * Math.log(1 - 2 * Math.abs(u))
  return Number((trueValue + noise).toFixed(3))
}

/**
 * Enforces strict k-anonymity on aggregate buckets: any cell with fewer than `minK`
 * distinct contributors has its value and exact count suppressed (`null`).
 */
export function enforceKAnonymityBuckets(
  buckets: readonly KAnonymityBucketInput[],
  options: { minK?: number, epsilon?: number, sensitivity?: number } = {},
): KAnonymityBucketOutput[] {
  const rawMinK = options.minK ?? 5
  if (!Number.isFinite(rawMinK)) {
    throw new RangeError('k-anonymity minK must be a finite number')
  }

  const minK = Math.max(2, Math.floor(rawMinK))
  return buckets.map((b) => {
    if (
      typeof b.distinctContributorCount !== 'number'
      || !Number.isFinite(b.distinctContributorCount)
      || b.distinctContributorCount < minK
      || typeof b.aggregateValue !== 'number'
      || !Number.isFinite(b.aggregateValue)
    ) {
      return {
        bucketKey: b.bucketKey,
        suppressed: true,
        contributorCount: null,
        value: null,
      }
    }

    const noisyVal = options.epsilon !== undefined && options.sensitivity !== undefined
      ? addLaplaceNoise(b.aggregateValue, options.sensitivity, options.epsilon)
      : b.aggregateValue
    return {
      bucketKey: b.bucketKey,
      suppressed: false,
      contributorCount: b.distinctContributorCount,
      value: noisyVal,
    }
  })
}
