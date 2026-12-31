/**
 * An env file's lines, with a quoted value that spans several of them (a PEM
 * key, a certificate) kept whole as one entry. Joining the entries with `\n`
 * gives the file back unchanged.
 *
 * Splitting on every newline read `KEY="-----BEGIN` as the whole value and
 * dropped the rest, and `env:encrypt` encrypted that first line and left the
 * key material below it in plain text.
 *
 * A quote is only taken to run on when a later line ends with its close. One
 * left open by mistake stays a value of one line, as it always was, instead of
 * swallowing the assignments after it.
 */
export function splitEnvLines(content: string): string[] {
  const lines = content.split('\n')
  const entries: string[] = []

  for (let i = 0; i < lines.length; i++) {
    const end = endOfValue(lines, i)
    entries.push(lines.slice(i, end + 1).join('\n'))
    i = end
  }

  return entries
}

/** The index of the line the assignment on `start` ends on. */
function endOfValue(lines: string[], start: number): number {
  const opening = lines[start]!.match(/^\s*(?:export\s+)?[\w.-]+\s*=\s*(["'])(.*)$/s)
  if (!opening)
    return start

  const quote = opening[1]!
  if (closingQuote(opening[2]!, quote) >= 0)
    return start

  for (let i = start + 1; i < lines.length; i++) {
    const close = closingQuote(lines[i]!, quote)
    if (close >= 0)
      return /^\s*(?:#.*)?$/.test(lines[i]!.slice(close + 1)) ? i : start
  }

  return start
}

function closingQuote(text: string, quote: string): number {
  for (let i = 0; i < text.length; i++) {
    if (quote === '"' && text[i] === '\\')
      i++
    else if (text[i] === quote)
      return i
  }

  return -1
}
