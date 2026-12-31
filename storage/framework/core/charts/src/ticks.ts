import { format } from '@ts-charts/format'
import { scaleLinear } from '@ts-charts/scale'

interface LinearScale {
  domain: (d: [number, number]) => LinearScale
  nice: (count?: number) => LinearScale
  ticks: (count?: number) => number[]
}

const createLinearScale = scaleLinear as unknown as () => LinearScale

export type NiceTicksResult = [number, ...number[]]

/**
 * Compute "nice" tick values for a numeric range.
 *
 * Delegates to `@ts-charts/scale`'s `scaleLinear().nice().ticks()` so we
 * inherit the same 1/2/5×10ⁿ progression D3 has battle-tested for a decade.
 */
export function niceTicks(min: number, max: number, count: number = 8): NiceTicksResult {
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min)
    return [Number.isFinite(min) ? min : 0]

  const safeCount = Number.isFinite(count) && count > 0 ? Math.min(100, Math.floor(count)) : 8
  const scale = createLinearScale().domain([min, max]).nice(safeCount)
  const [first, ...rest] = scale.ticks(safeCount)
  if (first === undefined)
    return [min, max]

  return [first, ...rest]
}

const SI = format('~s')

/**
 * Format a tick value compactly. Uses ts-charts SI notation (`1.5k`, `2.5M`)
 * which is what the dashboards expect, falling back to integer/2dp for
 * values under 1000.
 */
export function formatTick(value: number): string {
  if (!Number.isFinite(value))
    return ''

  const abs = Math.abs(value)
  if (abs >= 1000)
    return SI(value).replace('G', 'B').toUpperCase()
  if (Number.isInteger(value))
    return value.toString()

  return value.toFixed(2)
}
