/**
 * Lightweight Statistical Telemetry Anomaly Detector (Z-score & Hard Ceilings).
 *
 * Flags sensor drift, battery voltage sag, thermal delta spikes, vibration
 * anomalies, and API latency regressions with zero external dependencies.
 */

export interface BaselineStats {
  count: number
  mean: number
  stdDev: number
  min: number
  max: number
}

export interface AnomalyVerdict {
  anomalous: boolean
  zScore: number
  reason: string
  baseline: BaselineStats
}

export function computeRollingBaseline(samples: readonly number[]): BaselineStats {
  const valid = samples.filter(n => Number.isFinite(n))
  if (valid.length === 0)
    return { count: 0, mean: 0, stdDev: 0, min: 0, max: 0 }

  let sum = 0
  let min = valid[0]!
  let max = valid[0]!

  for (const v of valid) {
    sum += v
    if (v < min) min = v
    if (v > max) max = v
  }

  const mean = sum / valid.length
  const variance = valid.reduce((acc, v) => acc + (v - mean) ** 2, 0) / valid.length
  return {
    count: valid.length,
    mean: Math.round(mean * 1000) / 1000,
    stdDev: Math.round(Math.sqrt(variance) * 1000) / 1000,
    min,
    max,
  }
}

export function detectNumericAnomaly(
  observed: number,
  baselineSamples: readonly number[],
  options: { zThreshold?: number, hardMax?: number, hardMin?: number } = {},
): AnomalyVerdict {
  const baseline = computeRollingBaseline(baselineSamples)
  const zThreshold = Math.max(1, options.zThreshold ?? 3.0)

  if (options.hardMax !== undefined && observed > options.hardMax) {
    return {
      anomalous: true,
      zScore: baseline.stdDev > 0 ? Math.round(((observed - baseline.mean) / baseline.stdDev) * 100) / 100 : 99,
      reason: `Observed value (${observed}) exceeds hard safety ceiling (${options.hardMax}).`,
      baseline,
    }
  }

  if (options.hardMin !== undefined && observed < options.hardMin) {
    return {
      anomalous: true,
      zScore: baseline.stdDev > 0 ? Math.round(((observed - baseline.mean) / baseline.stdDev) * 100) / 100 : -99,
      reason: `Observed value (${observed}) dropped below hard safety floor (${options.hardMin}).`,
      baseline,
    }
  }

  if (baseline.count < 3 || baseline.stdDev === 0) {
    return {
      anomalous: false,
      zScore: 0,
      reason: 'Within expected operating bounds.',
      baseline,
    }
  }

  const zScore = Math.round(((observed - baseline.mean) / baseline.stdDev) * 100) / 100
  const anomalous = Math.abs(zScore) >= zThreshold
  return {
    anomalous,
    zScore,
    reason: anomalous
      ? `Observed value (${observed}) deviates by ${zScore} sigma from baseline mean ${baseline.mean}.`
      : 'Within expected statistical baseline.',
    baseline,
  }
}
