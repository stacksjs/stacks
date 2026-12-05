/**
 * What tax is owed on an amount, component by component.
 *
 * Rates are rows, an exemption lifts the ones marked `exemptible`, and the
 * result itemises what was charged and what was not — supporting country,
 * region/state, postalPrefix, taxClass, compound, and tax-inclusive (VAT/GST)
 * calculation modes.
 */

import type { BreakdownOptions, TaxBreakdown, TaxRateRow } from '../sales-tax'
import { db } from '@stacksjs/database/runtime'
import { breakdownFor, matchTaxRates } from '../sales-tax'

export { breakdownFor, matchTaxRates } from '../sales-tax'
export type { BreakdownOptions, TaxBreakdown, TaxComponent, TaxRateRow } from '../sales-tax'

/**
 * Every active tax rate matching the requested jurisdiction, postal prefix,
 * tax class, and code filters.
 */
export async function activeTaxRates(options: BreakdownOptions = {}): Promise<TaxRateRow[]> {
  const rows = await db
    .selectFrom('tax_rates')
    .where('status', '=', 'active')
    .selectAll()
    .execute() as unknown as TaxRateRow[]

  return matchTaxRates(rows, options)
}

/**
 * Read the active rates and apply them.
 *
 * The convenience form. An app that already holds the rates — a checkout
 * pricing several bags, say — should fetch once and call {@link breakdownFor}
 * per bag rather than querying each time.
 */
export async function taxFor(taxable: number, options: BreakdownOptions = {}): Promise<TaxBreakdown> {
  return breakdownFor(taxable, await activeTaxRates(options), options)
}
