/**
 * RFC 4180 CSV serialization with spreadsheet formula-injection (DDE)
 * neutralization for safe exports across Excel, LibreOffice, and Google Sheets.
 */

const FORMULA_TRIGGER = /^[=+\-@\t\r\n]/

export function sanitizeCsvCell(value: unknown): string {
  if (value === null || value === undefined)
    return ''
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
