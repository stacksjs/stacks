/**
 * RFC 4180 CSV serialization with spreadsheet formula-injection (DDE)
 * neutralization for safe exports across Excel, LibreOffice, and Google Sheets.
 */

const FORMULA_TRIGGER = /^[=+\-@\t\r\n]/

export function sanitizeCsvCell(value: unknown): string {
  if (value === null || value === undefined)
    return ''
  // A number is data, not a formula: `-12.5` was written as `'-12.5`, which a
  // spreadsheet reads as text. Only text can carry an injected formula.
  if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'bigint')
    return String(value)

  let str = String(value)
  if (FORMULA_TRIGGER.test(str) || FORMULA_TRIGGER.test(str.trimStart()))
    str = `'${str}`
  if (/[",\r\n]/.test(str))
    return `"${str.replace(/"/g, '""')}"`

  return str
}

export function toSafeCsv(
  headers: readonly string[],
  rows: readonly (readonly unknown[])[],
): string {
  const lines: string[] = [headers.map(h => sanitizeCsvCell(h)).join(',')]
  for (const row of rows)
    lines.push(row.map(cell => sanitizeCsvCell(cell)).join(','))
  return lines.join('\n')
}
