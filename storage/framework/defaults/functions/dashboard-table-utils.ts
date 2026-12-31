import { currencyExponent, minorToDecimal } from '@stacksjs/commerce/money'
import { parseDashboardDate } from './dashboard-dates'

export type TableColumnType = 'text' | 'number' | 'currency' | 'date' | 'datetime' | 'boolean' | 'badge'

/**
 * Compare two cell values with direction applied ONLY to non-missing, finite
 * values so null/empty/NaN always sort last in both ascending and descending
 * orders, and comparator transitivity is preserved.
 */
export function compareTableValues(
  a: unknown,
  b: unknown,
  type: TableColumnType | undefined,
  direction: 1 | -1 = 1,
): number {
  const aMissing = a === null || a === undefined || a === ''
  const bMissing = b === null || b === undefined || b === ''
  if (aMissing && bMissing)
    return 0
  if (aMissing)
    return 1
  if (bMissing)
    return -1

  if (type === 'number' || type === 'currency') {
    const numA = Number(a)
    const numB = Number(b)
    const aValid = Number.isFinite(numA)
    const bValid = Number.isFinite(numB)
    if (!aValid && !bValid)
      return 0
    if (!aValid)
      return 1
    if (!bValid)
      return -1

    return direction * (numA - numB)
  }

  if (type === 'date' || type === 'datetime') {
    const timeA = parseDashboardDate(a as string | number | Date).getTime()
    const timeB = parseDashboardDate(b as string | number | Date).getTime()
    const aValid = Number.isFinite(timeA)
    const bValid = Number.isFinite(timeB)
    if (!aValid && !bValid)
      return 0
    if (!aValid)
      return 1
    if (!bValid)
      return -1

    return direction * (timeA - timeB)
  }

  if (type === 'boolean')
    return direction * ((a ? 1 : 0) - (b ? 1 : 0))

  return direction * String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' })
}

/**
 * Match a table column filter. Dropdown `filterOptions` require an exact
 * case-insensitive match (so `active` never matches `inactive`), while
 * free-text column filters match by case-insensitive substring.
 */
export function matchesTableColumnFilter(
  cell: unknown,
  filterValue: string,
  hasFilterOptions: boolean,
): boolean {
  if (cell === null || cell === undefined)
    return false

  const cellText = String(cell).toLowerCase()
  const filterText = String(filterValue).toLowerCase()
  return hasFilterOptions ? cellText === filterText : cellText.includes(filterText)
}

/**
 * Convert a cell value for CSV export. Currency columns are stored in integer
 * minor units (cents/yen/fils) and exported as human-readable major-unit
 * decimal strings (e.g. `1999` USD -> `"19.99"`).
 */
export function formatTableCsvValue(
  value: unknown,
  type: TableColumnType | undefined,
  currencyCode?: string,
): unknown {
  if (value === null || value === undefined || value === '')
    return value

  if (type === 'currency') {
    const amount = Number(value)

    if (Number.isFinite(amount) && Number.isInteger(amount)) {
      try {
        return minorToDecimal(amount, currencyExponent(currencyCode))
      }
      catch {
        return value
      }
    }
  }

  return value
}
