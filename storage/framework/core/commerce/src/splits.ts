/**
 * Exact integer bill splitting and weighted cent allocation.
 *
 * Financial splits must conserve every minor unit without rounding drift or
 * order-dependent cent loss. Every helper here operates exclusively on safe
 * non-negative integers (minor currency units such as cents).
 */

/**
 * Split a total evenly across `ways` shares without losing or inventing a cent.
 *
 * Remainders are distributed one minor unit at a time to the earliest shares,
 * so splitting 1000 cents 3 ways yields `[334, 333, 333]`.
 */
export function splitEvenly(totalCents: number, ways: number): number[] {
  if (!Number.isSafeInteger(totalCents) || totalCents < 0 || !Number.isSafeInteger(ways) || ways < 1)
    return []

  const base = Math.floor(totalCents / ways)
  const remainder = totalCents - base * ways

  return Array.from({ length: ways }, (_, index) => base + (index < remainder ? 1 : 0))
}

/**
 * Allocate exact minor units proportionally by weight using the largest-remainder
 * (Hamilton) method with `BigInt` precision and deterministic index tie-breaking.
 *
 * Returns `null` when any input is negative, non-integer, or the weights sum to 0.
 */
export function allocateByWeight(totalCents: number, weights: readonly number[]): number[] | null {
  const weightTotal = weights.reduce((sum, weight) => sum + weight, 0)

  if (
    !Number.isSafeInteger(weightTotal)
    || weightTotal <= 0
    || !Number.isSafeInteger(totalCents)
    || totalCents < 0
    || weights.some(weight => !Number.isSafeInteger(weight) || weight < 0)
  ) {
    return null
  }

  const denominator = BigInt(weightTotal)
  const portions = weights.map((weight, index) => {
    const numerator = BigInt(totalCents) * BigInt(weight)
    return { index, cents: Number(numerator / denominator), remainder: numerator % denominator }
  })
  const remaining = totalCents - portions.reduce((sum, portion) => sum + portion.cents, 0)
  const rank = portions
    .slice()
    .sort((a, b) => (a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1))
  for (const portion of rank.slice(0, remaining))
    portion.cents++
  return portions.map(portion => portion.cents)
}

/**
 * Allocate one share from `shareAmounts` across party `balances` in deterministic
 * share order so issuing split settlements or partial refunds in any order never
 * changes a share's allocation or reverses the same minor unit twice.
 */
export function allocateSequentialShares<T extends { cents: number }>(
  balances: readonly T[],
  shareAmounts: readonly number[],
  targetIndex: number,
): T[] | null {
  if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= shareAmounts.length)
    return null

  const remaining = balances.map(row => row.cents)
  if (
    remaining.some(amount => !Number.isSafeInteger(amount) || amount < 0)
    || shareAmounts.some(amount => !Number.isSafeInteger(amount) || amount < 0)
  ) {
    return null
  }

  const balanceTotal = remaining.reduce((sum, amount) => sum + amount, 0)
  const shareTotal = shareAmounts.reduce((sum, amount) => sum + amount, 0)
  if (!Number.isSafeInteger(balanceTotal) || !Number.isSafeInteger(shareTotal) || shareTotal !== balanceTotal)
    return null

  for (const [index, amount] of shareAmounts.entries()) {
    const part = amount === 0 ? remaining.map(() => 0) : allocateByWeight(amount, remaining)
    if (!part || part.some((cents, position) => cents > remaining[position]!))
      return null

    if (index === targetIndex) {
      return balances
        .map((row, position) => ({ ...row, cents: part[position]! }))
        .filter(row => row.cents > 0)
    }

    part.forEach((cents, position) => {
      remaining[position] = remaining[position]! - cents
    })
  }

  return null
}
