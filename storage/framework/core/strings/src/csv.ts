export interface CsvOptions {
  /** Make textual cells safe to open in spreadsheet programs. Enabled by default. */
  spreadsheetSafe?: boolean
  /** Excel and similar programs use this to identify UTF-8. */
  bom?: boolean
}
/** RFC 4180 escaping, CRLF lines and optional UTF-8 BOM. Numeric negatives stay numeric. */
export function csvCell(value: unknown, options: CsvOptions = {}): string {
  if (value === null || value === undefined) return ''

  let text = String(value)
  const isNumericOrBoolean = typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint'
  // eslint-disable-next-line no-control-regex
  if (options.spreadsheetSafe !== false && !isNumericOrBoolean && /^(?:[\s\u0000-\u001F]*[=+@-]|[\t\r])/.test(text))
    text = `'${text}`
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function toCsv(header: readonly string[], rows: readonly (readonly unknown[])[], options: CsvOptions = {}): string {
  return (options.bom ? '\uFEFF' : '') + [header, ...rows].map((row) => {
    const record = row.map(cell => csvCell(cell, options)).join(',')
    // An unquoted empty field on its own is indistinguishable from a blank line.
    return (row.length || header.length) === 1 && record === '' ? '""' : record
  }).join('\r\n')
}
