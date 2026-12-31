const FORMULA_PREFIX = /^[\t\r ]*[=+\-@\t\r]/

/**
 * Neutralize spreadsheet formula-injection payloads (OWASP CSV Injection).
 * Preserves plain negative finite numbers (e.g. `-42`, `-12.50`) so numeric
 * columns stay intact.
 */
export function neutralizeCsvFormula(raw: string): string {
  const isPlainNegativeNumber = /^-\d+(?:\.\d+)?$/.test(raw.trim())
  return !isPlainNegativeNumber && FORMULA_PREFIX.test(raw)
    ? `'${raw}`
    : raw
}

/**
 * Escape a single CSV cell with OWASP formula-injection protection and
 * RFC 4180 quoting (including `\r`).
 */
export function escapeCsvCell(value: unknown, options: { alwaysQuote?: boolean } = {}): string {
  if (value === null || value === undefined)
    return options.alwaysQuote ? '""' : ''

  let raw: string

  if (value instanceof Date) {
    raw = value.toISOString()
  }
  else if (typeof value === 'object') {
    try {
      raw = JSON.stringify(value)
    }
    catch {
      raw = String(value)
    }
  }
  else {
    raw = String(value)
  }

  const safe = neutralizeCsvFormula(raw)
  if (options.alwaysQuote || /[",\r\n]/.test(safe))
    return `"${safe.replaceAll('"', '""')}"`

  return safe
}
