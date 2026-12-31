export interface ParsedEnvironmentEntry {
  key: string
  rawKey: string
  rawValue: string
  startLine: number
  endLine: number
}

export function serializeEnvironmentValue(value: string): string {
  if (!value)
    return ''
  if (/^[A-Za-z0-9_./:@+-]+$/.test(value))
    return value

  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')}"`
}

function findUnescapedQuote(text: string, quote: '"' | '\''): number {
  for (let i = 0; i < text.length; i++) {
    if (quote === '"' && text[i] === '\\') {
      i++
      continue
    }

    if (text[i] === quote)
      return i
  }

  return -1
}

function stripExportPrefix(rawKey: string): string {
  return rawKey.trim().replace(/^export\s+/i, '').trim()
}

/**
 * Parse `.env` entries with full support for quoted multiline values and
 * optional `export ` prefixes. Comments and blank lines are skipped.
 */
export function parseEnvironmentEntries(content: string): ParsedEnvironmentEntry[] {
  const normalized = content.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  const entries: ParsedEnvironmentEntry[] = []

  let i = 0

  while (i < lines.length) {
    const sourceLine = lines[i] ?? ''
    const trimmed = sourceLine.trim()

    if (!trimmed || trimmed.startsWith('#')) {
      i++
      continue
    }

    const separator = sourceLine.indexOf('=')

    if (separator < 1) {
      i++
      continue
    }

    const rawKey = sourceLine.slice(0, separator)
    const key = stripExportPrefix(rawKey)

    if (!key) {
      i++
      continue
    }

    const startLine = i
    const afterEq = sourceLine.slice(separator + 1)
    const leadingTrimmed = afterEq.trimStart()

    if (leadingTrimmed.startsWith('"') || leadingTrimmed.startsWith('\'')) {
      const quote = leadingTrimmed[0] as '"' | '\''
      const rest = leadingTrimmed.slice(1)
      let rawValue = leadingTrimmed

      if (findUnescapedQuote(rest, quote) === -1) {
        const parts = [leadingTrimmed]

        while (i + 1 < lines.length) {
          i++
          const nextLine = lines[i] ?? ''
          parts.push(nextLine)
          if (findUnescapedQuote(nextLine, quote) !== -1)
            break
        }

        rawValue = parts.join('\n')
      }

      entries.push({ key, rawKey: rawKey.trim(), rawValue, startLine, endLine: i })
      i++
      continue
    }

    entries.push({ key, rawKey: rawKey.trim(), rawValue: afterEq.trim(), startLine, endLine: i })
    i++
  }

  return entries
}

export function countEnvironmentVariables(content: string): number {
  return parseEnvironmentEntries(content).length
}

export function hasEnvironmentVariable(content: string, key: string): boolean {
  const normalizedKey = key.trim()
  if (!normalizedKey)
    return false

  return parseEnvironmentEntries(content).some(entry => entry.key === normalizedKey)
}

/**
 * Normalize whitespace around `.env` assignments while preserving multiline
 * quoted values (such as PEM keys or certificates) verbatim.
 */
export function formatEnvironmentContent(content: string): string {
  const normalized = content.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')
  const output: string[] = []
  let consecutiveBlanks = 0

  let i = 0

  while (i < lines.length) {
    const sourceLine = lines[i] ?? ''
    const trimmed = sourceLine.trim()

    if (!trimmed) {
      consecutiveBlanks++
      if (consecutiveBlanks <= 1)
        output.push('')
      i++
      continue
    }

    consecutiveBlanks = 0

    if (trimmed.startsWith('#')) {
      output.push(sourceLine.trimEnd())
      i++
      continue
    }

    const separator = sourceLine.indexOf('=')

    if (separator < 1) {
      output.push(sourceLine.trimEnd())
      i++
      continue
    }

    const rawKey = sourceLine.slice(0, separator).trim()
    const afterEq = sourceLine.slice(separator + 1)
    const leadingTrimmed = afterEq.trimStart()

    if (leadingTrimmed.startsWith('"') || leadingTrimmed.startsWith('\'')) {
      const quote = leadingTrimmed[0] as '"' | '\''
      const rest = leadingTrimmed.slice(1)

      if (findUnescapedQuote(rest, quote) === -1) {
        output.push(`${rawKey}=${leadingTrimmed}`)

        while (i + 1 < lines.length) {
          i++
          const nextLine = lines[i] ?? ''
          output.push(nextLine)
          if (findUnescapedQuote(nextLine, quote) !== -1)
            break
        }

        i++
        continue
      }
    }

    output.push(`${rawKey}=${afterEq.trim()}`)
    i++
  }

  const joined = output.join('\n')
  return joined.endsWith('\n') ? joined : `${joined}\n`
}
