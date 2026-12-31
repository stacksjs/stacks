/** Locate the whitespace introducing a trailing comment, outside a quoted value. */
export function inlineCommentIndex(raw: string): number {
  const value = raw.trimStart()
  const quote = value[0]
  if (quote !== '"' && quote !== "'")
    return raw.search(/\s+#/)

  for (let i = 1; i < value.length; i++) {
    if (quote === '"' && value[i] === '\\') {
      i++
      continue
    }

    if (value[i] === quote) {
      const end = raw.length - value.length + i + 1
      return /^\s+#/.test(raw.slice(end)) ? end : -1
    }
  }

  return -1
}
