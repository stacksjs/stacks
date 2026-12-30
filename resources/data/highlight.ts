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

const BUDDY_VERBS = [
  'dev', 'build', 'test', 'lint', 'typecheck', 'deploy', 'upgrade', 'migrate',
  'seed', 'setup', 'new', 'add', 'clean', 'fresh', 'doctor', 'about', 'list',
  'version', 'release', 'commit', 'dns', 'cloud', 'db', 'cache', 'queue',
  'mail', 'email', 'auth', 'env', 'key', 'gdpr', 'compliance', 'commerce',
  'stripe', 'server', 'config', 'security', 'generate', 'make', 'tinker',
  'domains', 'package', 'serve',
].join('|')

const BUDDY_NAMESPACES = [
  'queue', 'gdpr', 'commerce', 'compliance', 'dev', 'build', 'deploy', 'mail',
  'config', 'migrate', 'stripe', 'auth', 'setup', 'env', 'lint', 'make',
  'generate', 'server', 'security',
].join('|')

const VALUE_FLAGS = 'from|source|provider|fail-on'

/**
 * Single-pass tokenizer for marketing prose. Escapes HTML first, converts
 * explicit Markdown backticks, and wraps CLI commands, flags, namespaced
 * Buddy subcommands, file paths, app routes, API calls, model traits, and
 * environment variable names in `<code class="inline-code">`.
 */
const INLINE_CODE_TOKEN = new RegExp([
  // 1. Explicit Markdown backticks
  '`([^`\\n]+)`',
  // 2. Full panx / bunx / npx invocations (e.g. `bunx @stacksjs/buddy new my-app`)
  `\\b(?:panx|bunx|npx)\\s+(?:@stacksjs\\/buddy|buddy)\\s+(?:${BUDDY_VERBS})(?::[a-z0-9*:-]+)?(?:\\s+(?:--(?:${VALUE_FLAGS})\\s+[a-z0-9._-]+|--[a-z][a-z0-9-]*|https?:\\/\\/[^\\s,;)]+|[a-z0-9._/-]+))?(?:\\s+(?:--(?:${VALUE_FLAGS})\\s+[a-z0-9._-]+|--[a-z][a-z0-9-]*))*`,
  // 3. Full buddy CLI commands including URLs, project/PascalCase targets, and flags
  `\\bbuddy\\s+(?:new\\s+[a-z][a-z0-9]*-[a-z0-9-]+|make:[a-z0-9*:-]+(?:\\s+[A-Z][A-Za-z0-9]*)?|(?:${BUDDY_VERBS})(?::[a-z0-9*:-]+)?)(?:\\s+https?:\\/\\/[^\\s,;)]+)?(?:\\s+(?:--(?:${VALUE_FLAGS})\\s+[a-z0-9._-]+|--[a-z][a-z0-9-]*))*`,
  // 4. Standalone CLI flags (with optional value for --from/--source/--provider/--fail-on)
  `(?<![A-Za-z0-9-])(?:--(?:${VALUE_FLAGS})\\s+[a-z0-9._-]+|--[a-z][a-z0-9-]*)`,
  // 5. Bare colon-namespaced Buddy subcommands (e.g. queue:dlq, gdpr:erase)
  `\\b(?:${BUDDY_NAMESPACES}):[a-z0-9*:-]+`,
  // 6. Project file paths and directories (e.g. config/cloud.ts, ./resources/views, app/Actions/)
  `(?:\\.\\/)?(?:app|config|routes|resources|database|storage|public|tests)\\/(?:[A-Za-z0-9_.*:-]+(?:\\/[A-Za-z0-9_.*:-]+)*\\/?)?`,
  // 7. Well-known project files and file extensions
  '\\b(?:AGENTS|CLAUDE|SKILL|README)\\.md\\b',
  '\\b(?:package\\.json|bunfig\\.toml|tsconfig\\.json|craft\\.config\\.ts|stx\\.config\\.ts)\\b',
  '(?<![A-Za-z0-9])\\.(?:stx|d\\.ts|env(?:\\.[a-z]+)?)\\b',
  // 8. Concrete app routes (avoiding slashes in prose like SOC 2/HIPAA/GDPR)
  '(?<=[\\s(])\\/(?:(?:products|collections|product|product-category)\\/|library\\/page-builder|security\\/compliance|docs(?:\\/[a-z0-9/-]+)?|blog(?:\\/[a-z0-9/-]+)?|api(?:\\/[a-z0-9/-]+)?|admin|dashboard|payments\\/checkout)(?![A-Za-z0-9_-])',
  // 9. API calls, model traits, env vars, and runner names
  '\\b(?:define[A-Z]\\w*|create[A-Z]\\w*|extend[A-Z]\\w*|paymentDriver|notFound|[a-z]+\\.[a-zA-Z0-9_]+)\\(\\)',
  '\\b(?:useApi|useAuth|useUuid|useTimestamps|useSoftDeletes|useSearch|useSeeder|useAudit|useActivityLog)\\b',
  '\\b(?:APP_KEY|DB_CONNECTION|ANTHROPIC_API_KEY|STRIPE_[A-Z0-9_]+)\\b',
  '\\b(?:bunx|npx|panx)\\b',
].join('|'), 'g')

function wrapInlineCode(code: string): string {
  // Short commands, flags, paths, and routes stay intact on one line so
  // tokens like `--customers`, `buddy upgrade`, or `/product-category/`
  // never break awkwardly mid-flag or mid-word.
  if (code.length <= 24)
    return `<code class="inline-code inline-code--nowrap">${code}</code>`

  // In longer multi-word commands, keep `--flag` tokens atomic so a line
  // break never splits `-` from `-from`.
  const body = code.replace(/(?<![A-Za-z0-9-])--[a-z][a-z0-9-]*/g, flag => `<span class="inline-code-seg">${flag}</span>`)
  return `<code class="inline-code">${body}</code>`
}

/**
 * Formats plain marketing prose into safe HTML with Markdown-style inline
 * `<code>` pills around CLI commands, flags, paths, routes, and APIs.
 * Keeps underlying data strings plain text for JSON-LD, meta tags, and /llms.txt.
 */
export function formatInlineCode(text: string): string {
  return escapeHtml(text).replace(INLINE_CODE_TOKEN, (match, backtickContent?: string) => {
    if (backtickContent !== undefined)
      return wrapInlineCode(backtickContent)

    // Never swallow trailing sentence punctuation (e.g. `config/cloud.ts.` or `https://your-store.com.`).
    let code = match
    let trailing = ''

    while (code.length > 1 && /[.,;:!?)]$/.test(code) && !code.endsWith('()')) {
      trailing = code.slice(-1) + trailing
      code = code.slice(0, -1)
    }

    return `${wrapInlineCode(code)}${trailing}`
  })
}
