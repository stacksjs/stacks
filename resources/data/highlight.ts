/**
 * A very small TypeScript highlighter for the marketing code panels.
 *
 * The home page hand-wrote its `<span class="tok-*">` tags directly into the
 * template, which is fine for exactly one snippet and unmaintainable for
 * nine: the code stops being readable in the source, and an edit means
 * re-balancing tags by hand. The feature data holds plain code; this turns it
 * into the same markup at render time, against the same `.tok-*` classes the
 * stylesheet already defines.
 *
 * It is a lexer for display, not a parser. It does not know scope and does
 * not need to. What it must not do is mangle the input, so it escapes first
 * and matches comments and strings before anything else, which is what stops
 * a keyword inside a string from being coloured as code.
 */

/** Escape only what can open a tag. Quotes stay literal so strings still match. */
export function escapeHtml(code: string): string {
  return code.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

const KEYWORDS = [
  'import', 'export', 'default', 'from', 'as', 'const', 'let', 'var', 'return',
  'async', 'await', 'function', 'new', 'if', 'else', 'for', 'of', 'in', 'class',
  'interface', 'type', 'extends', 'implements', 'throw', 'try', 'catch', 'typeof',
]

/**
 * One pass, alternation ordered by precedence: a `//` inside a string is not a
 * comment, and a keyword inside either is not a keyword, so both win first.
 */
const TOKEN = new RegExp([
  '(\\/\\/[^\\n]*|(?:^|\\n)[ \\t]*#[^\\n]*)', // comment (TS // or shell #)
  '(\'(?:[^\'\\\\]|\\\\.)*\'|"(?:[^"\\\\]|\\\\.)*"|`(?:[^`\\\\]|\\\\.)*`)', // string
  `\\b(${KEYWORDS.join('|')})\\b`,
  '\\b(true|false|null|undefined)\\b',
  '\\b([A-Za-z_$][\\w$]*)(?=\\s*\\()', // call
  '\\b([A-Za-z_$][\\w$]*)(?=\\s*:)', // object key
].join('|'), 'g')

export function highlight(code: string): string {
  return escapeHtml(code).replace(
    TOKEN,
    (match, comment, string, keyword, literal, call, prop) => {
      if (comment)
        return `<span class="tok-com">${comment}</span>`
      if (string)
        return `<span class="tok-str">${string}</span>`
      if (keyword)
        return `<span class="tok-key">${keyword}</span>`
      if (literal)
        return `<span class="tok-bool">${literal}</span>`
      if (call)
        return `<span class="tok-fn">${call}</span>`
      if (prop)
        return `<span class="tok-prop">${prop}</span>`

      return match
    },
  )
}

const CLI_TOKEN = new RegExp([
  '(\'(?:[^\'\\\\]|\\\\.)*\'|"(?:[^"\\\\]|\\\\.)*")', // quoted string
  '(https?:\\/\\/[^\\s]+)', // url
  '(&amp;&amp;|\\|\\||\\|)', // shell operators
  '(--?[a-zA-Z0-9][a-zA-Z0-9-]*(?:=[^\\s]+)?)', // cli flags
  '\\b(panx|bunx|npx|buddy|pantry|bun|curl|bash|git)\\b', // primary binaries
  '\\b([a-z]+:[a-z0-9:-]+)\\b', // buddy namespaced subcommands (setup:ai, security:scan)
].join('|'), 'g')

/**
 * Highlights shell and Buddy CLI commands for interactive terminal blocks.
 * Escapes HTML before tokenizing so arbitrary command text stays safe.
 */
export function highlightCli(command: string): string {
  return escapeHtml(command).replace(
    CLI_TOKEN,
    (match, string, url, op, flag, bin, subcmd) => {
      if (string)
        return `<span class="tok-str">${string}</span>`
      if (url)
        return `<span class="tok-str">${url}</span>`
      if (op)
        return `<span class="tok-op">${op}</span>`
      if (flag)
        return `<span class="tok-flag">${flag}</span>`
      if (bin)
        return `<span class="tok-cmd">${bin}</span>`
      if (subcmd)
        return `<span class="tok-fn">${subcmd}</span>`

      return match
    },
  )
}

export interface DiffLine {
  line: number
  kind: 'ctx' | 'add' | 'del'
  code: string
}

/**
 * Renders a unified diff hunk with monospace line numbers, +/- markers,
 * and syntax-highlighted TypeScript inside every row.
 */
export function highlightDiff(lines: DiffLine[]): string {
  return lines
    .map((entry) => {
      const sign = entry.kind === 'add' ? '+' : entry.kind === 'del' ? '-' : ' '
      return `<span class="diff-row diff-row--${entry.kind}"><span class="diff-num">${entry.line}</span><span class="diff-sign">${sign}</span><span class="diff-code">${highlight(entry.code)}</span></span>`
    })
    .join('\n')
}
