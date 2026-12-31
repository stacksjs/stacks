/**
 * What tax is owed on an amount, component by component.
 *
 * The tax rates a dashboard manages did not price anything. `recomputeOrderTotals`
 * takes a single `taxRateId`, multiplies once, and returns one number — so a
 * business whose tax is a sum of parts had to blend them into one rate before
 * storing it, and a blended rate cannot answer the question that matters when
 * a customer is exempt: exempt from *which part*?
 *
 * Most jurisdictions tax in parts and lift some of them for some buyers.
 * Groceries escape VAT but not a deposit levy. A Californian medical cannabis
 * patient is exempt from sales tax and still pays excise and the city's
 * business tax. Blending those into one number leaves an application choosing
 * between over-charging the exempt customer and under-collecting tax it owes.
 *
 * So: rates are rows, an exemption lifts the ones marked `exemptible`, and the
 * result itemises what was charged and what was not.
 *
 * The calculation is pure and imports nothing, so a register in the browser
 * shows the tax before it charges (`@stacksjs/commerce/sales-tax`); the rates
 * a dashboard manages are read by `taxFor` in the tax module.
 */

/** One component, as it applied to this sale. */
export interface TaxComponent {
  id: number
  /** Stable identifier for code to branch on. */
  code: string
  /** What an operator called it, for the receipt. */
  name: string
  /** Decimal multiplier — `0.095` for 9.5%. */
  rate: number
  /** Cents charged for this component. Zero when it was exempted. */
  amount: number
  /** Whether an exemption lifted it on this sale. */
  exempted: boolean
  /** True when this component compounded on top of prior tax components. */
  compound?: boolean
}

export interface TaxBreakdown {
  /** The net taxable amount tax was computed on (cents). */
  taxable: number
  /** Every component that applied, charged or not. */
  components: TaxComponent[]
  /** Total charged, in cents. */
  tax: number
  /** Total lifted by the exemption, in cents. */
  exempted: number
  /** Present in `taxInclusive` mode: the net pre-tax amount in cents (`net + tax === gross`). */
  net?: number
  /** Present in `taxInclusive` mode: the original tax-inclusive gross amount in cents. */
  gross?: number
  /** True when tax was extracted from a tax-inclusive price (VAT/GST mode). */
  taxInclusive?: boolean
}

export interface BreakdownOptions {
  /**
   * The buyer qualifies for an exemption, so components marked `exemptible`
   * are not charged.
   *
   * What qualifies is the application's business — a medical card, a resale
   * certificate, a charity number. By the time it reaches here that has been
   * decided.
   */
  exempt?: boolean
  /** Limit to these codes. Absent means every active rate. */
  codes?: string[]
  /** Limit to one country (case-insensitive; rate rows with `*` or blank match any country). */
  country?: string
  /** Limit to one region / province / state (case-insensitive). */
  region?: string
  /** Alias for `region`. */
  state?: string
  /**
   * Buyer's postal/ZIP code or prefix. Matches rate rows whose `postalPrefix`
   * is empty/`*` OR is a case-insensitive prefix of this value.
   */
  postalPrefix?: string
  /** Product tax class (e.g. `standard`, `reduced`, `zero`, `groceries`, `digital`). */
  taxClass?: string
  /**
   * Enable compound taxation. When `true` and individual rows do not specify
   * `compound`, components after the first compound on prior charged taxes.
   * Rows with `compound: true` always compound on non-compound charged taxes.
   */
  compound?: boolean
  /**
   * VAT/GST tax-inclusive mode: treats the input amount as gross (already
   * containing tax) and extracts net + itemised tax components such that
   * `net + tax === gross`.
   */
  taxInclusive?: boolean
}

/** One tax rate row, in the terms the breakdown reads it. */
export interface TaxRateRow {
  id?: number | string
  name?: string
  code?: string
  rate?: number | string | null
  exemptible?: boolean
  country?: string | null
  region?: string | null
  state?: string | null
  postalPrefix?: string | null
  postal_prefix?: string | null
  taxClass?: string | null
  tax_class?: string | null
  compound?: boolean
  priority?: number
}

/**
 * A stored rate as a decimal multiplier.
 *
 * Rates are entered as percentages, because that is how tax is written down
 * and how the dashboard asks for it. Multiplying by a percentage would charge
 * a hundred times too much, which is the kind of error that reaches a
 * customer's card before anyone notices.
 */
export function multiplierOf(rate: unknown): number {
  const percent = Number(rate)

  return Number.isFinite(percent) && percent > 0 ? percent / 100 : 0
}

function norm(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function matchesLocation(rowValue: unknown, wanted: string): boolean {
  if (!wanted)
    return true

  const rv = norm(rowValue)
  if (!rv || rv === '*')
    return true

  return rv === wanted
}

function matchesPostalPrefix(rowPrefix: unknown, buyerPostal: string): boolean {
  const prefix = norm(rowPrefix).replace(/\s+/g, '')
  if (!prefix || prefix === '*')
    return true
  if (!buyerPostal)
    return false

  return buyerPostal.startsWith(prefix)
}

function matchesTaxClass(rowClass: unknown, wantedClass: string): boolean {
  const rc = norm(rowClass)

  if (!wantedClass) {
    // When caller didn't specify a class, match rates with no class or 'standard'.
    return !rc || rc === '*' || rc === 'standard'
  }

  if (!rc || rc === '*')
    return true

  return rc === wantedClass
}

/**
 * Filter tax rate rows by codes, country, region/state, postalPrefix, and
 * taxClass, ordered by `priority` (ascending) with non-compound before compound.
 */
export function matchTaxRates<T extends TaxRateRow>(
  rates: readonly T[],
  options: BreakdownOptions = {},
): T[] {
  const wantedCodes = options.codes?.length ? new Set(options.codes) : null
  const wantedCountry = norm(options.country)
  const wantedRegion = norm(options.region ?? options.state)
  const wantedPostal = norm(options.postalPrefix).replace(/\s+/g, '')
  const wantedClass = norm(options.taxClass)

  const filtered = rates.filter((row) => {
    if (wantedCodes && !wantedCodes.has(String(row.code ?? '')))
      return false
    if (!matchesLocation(row.country, wantedCountry))
      return false
    if (!matchesLocation(row.region ?? row.state, wantedRegion))
      return false
    if (!matchesPostalPrefix(row.postalPrefix ?? row.postal_prefix, wantedPostal))
      return false
    if (!matchesTaxClass(row.taxClass ?? row.tax_class, wantedClass))
      return false

    return true
  })

  // Preserve original relative order unless priority/compound demands ordering.
  const hasExplicitOrdering = filtered.some(r => Boolean(r.compound) || typeof r.priority === 'number')
  if (!hasExplicitOrdering)
    return filtered

  return filtered
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      const aComp = a.row.compound ? 1 : 0
      const bComp = b.row.compound ? 1 : 0
      if (aComp !== bComp)
        return aComp - bComp

      const aPrio = typeof a.row.priority === 'number' ? a.row.priority : 0
      const bPrio = typeof b.row.priority === 'number' ? b.row.priority : 0
      if (aPrio !== bPrio)
        return aPrio - bPrio

      return a.index - b.index
    })
    .map(entry => entry.row)
}

/**
 * Tax on `taxable` cents, itemised.
 *
 * Supports:
 *   - Jurisdiction filtering (`country`, `region`/`state`, `postalPrefix`, `taxClass`, `codes`)
 *   - Selective exemptions (`exempt` lifting `exemptible` components)
 *   - Compound taxes (`row.compound` or `options.compound`)
 *   - Tax-inclusive VAT/GST extraction (`options.taxInclusive`)
 */
export function breakdownFor(
  taxable: number,
  rates: readonly TaxRateRow[],
  options: BreakdownOptions = {},
): TaxBreakdown {
  const inputAmount = Math.max(0, Math.round(taxable))
  const applicable = matchTaxRates(rates, options)

  const anyRowCompound = applicable.some(row => Boolean(row.compound))
  const isComponentCompound = (row: TaxRateRow, index: number): boolean => {
    if (anyRowCompound)
      return Boolean(row.compound)

    return Boolean(options.compound && index > 0)
  }

  if (options.taxInclusive) {
    // Compute BOTH the full tax-inclusive factor (all applicable rates, so
    // exempted tax is extracted from the true pre-tax net rather than the
    // unexempted gross) and the active (non-exempted) factor.
    let activeNonCompoundSum = 0
    const activeCompoundRates: number[] = []
    let fullNonCompoundSum = 0
    const fullCompoundRates: number[] = []

    for (let i = 0; i < applicable.length; i++) {
      const row = applicable[i]!
      const rate = multiplierOf(row.rate)
      const comp = isComponentCompound(row, i)
      if (comp)
        fullCompoundRates.push(rate)
      else
        fullNonCompoundSum += rate

      const lifted = Boolean(options.exempt && row.exemptible)
      if (lifted)
        continue

      if (comp)
        activeCompoundRates.push(rate)
      else
        activeNonCompoundSum += rate
    }

    let fullFactor = 1 + fullNonCompoundSum
    for (const rate of fullCompoundRates)
      fullFactor *= (1 + rate)

    let activeFactor = 1 + activeNonCompoundSum
    for (const rate of activeCompoundRates)
      activeFactor *= (1 + rate)

    const hasExemption = fullFactor !== activeFactor
    const net = fullFactor > 0 ? Math.round(inputAmount / fullFactor) : inputAmount
    const targetTax = hasExemption
      ? Math.max(0, Math.round(net * (activeFactor - 1)))
      : Math.max(0, inputAmount - net)

    const components: TaxComponent[] = []
    let runningTax = 0
    let fullRunningTax = 0
    let exempted = 0

    for (let i = 0; i < applicable.length; i++) {
      const row = applicable[i]!
      const rate = multiplierOf(row.rate)
      const comp = isComponentCompound(row, i)
      const lifted = Boolean(options.exempt && row.exemptible)
      const componentBase = comp ? net + (lifted ? fullRunningTax : runningTax) : net
      const full = Math.round(componentBase * rate)
      fullRunningTax += full

      if (lifted)
        exempted += full
      else
        runningTax += full

      components.push({
        id: Number(row.id),
        code: String(row.code ?? ''),
        name: String(row.name ?? ''),
        rate,
        amount: lifted ? 0 : full,
        exempted: lifted,
        ...(comp && { compound: true }),
      })
    }

    // Reconcile any rounding difference onto active positive-rate components
    // so the itemised lines always sum to `gross - net` (`net + tax === gross`).
    let roundingDelta = targetTax - runningTax

    while (roundingDelta !== 0) {
      let targetIdx = -1

      for (let i = 0; i < components.length; i++) {
        const c = components[i]!
        if (c.exempted || c.rate <= 0)
          continue
        if (roundingDelta < 0 && c.amount <= 0)
          continue

        if (targetIdx === -1 || c.amount > components[targetIdx]!.amount)
          targetIdx = i
      }

      if (targetIdx === -1)
        break

      const step = roundingDelta > 0
        ? roundingDelta
        : -Math.min(components[targetIdx]!.amount, -roundingDelta)
      components[targetIdx]!.amount += step
      roundingDelta -= step
    }

    runningTax = components.reduce((sum, c) => sum + c.amount, 0)

    return {
      taxable: net,
      net,
      gross: inputAmount,
      taxInclusive: true,
      components,
      tax: runningTax,
      exempted,
    }
  }

  // Standard tax-exclusive calculation.
  const components: TaxComponent[] = []
  let tax = 0
  let exempted = 0

  for (let i = 0; i < applicable.length; i++) {
    const row = applicable[i]!
    const rate = multiplierOf(row.rate)
    const comp = isComponentCompound(row, i)
    const componentBase = comp ? inputAmount + tax : inputAmount
    const full = Math.round(componentBase * rate)
    const lifted = Boolean(options.exempt && row.exemptible)

    if (lifted)
      exempted += full
    else
      tax += full

    components.push({
      id: Number(row.id),
      code: String(row.code ?? ''),
      name: String(row.name ?? ''),
      rate,
      amount: lifted ? 0 : full,
      exempted: lifted,
      ...(comp && { compound: true }),
    })
  }

  return { taxable: inputAmount, components, tax, exempted }
}
