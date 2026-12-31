import { readFileSync } from 'node:fs'

/**
 * Compare dashboard markup independently of how the formatter wraps attributes.
 * Keep quoted values (including comparisons and arrow functions), script text
 * and whitespace between elements intact.
 */
export function dashboardSource(file: string, encoding: 'utf8'): string {
  const source = readFileSync(file, encoding)
  if (!file.endsWith('.stx'))
    return source

  return source.replace(/<[A-Za-z][\w.-]*(?:\s+[^\s<>"'=/]+(?:=(?:"[^"]*"|'[^']*'))?)*\s*\/?>/g, tag =>
    tag.replace(/"[^"]*"|'[^']*'|\s*\n\s*/g, (part, offset) => {
      if (part.startsWith('"') || part.startsWith("'"))
        return part

      return tag[offset + part.length] === '>' ? '' : ' '
    }))
}
