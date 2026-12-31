import type { ErrorSolution } from './solutions'
import { ERROR_PAGE_CSS } from './error-page-styles'

export type EditorName =
  | 'vscode'
  | 'vscode-insiders'
  | 'cursor'
  | 'zed'
  | 'phpstorm'
  | 'webstorm'
  | 'sublime'
  | 'idea'

export interface ParsedFrame {
  file: string
  line: number
  column?: number
  function?: string
  absoluteFile: string
  isFramework: boolean
}

interface QueryInfo {
  query: string
  time?: number
  connection?: string
}

interface RequestContext {
  method: string
  url: string
  headers: Record<string, string>
  queryParams?: Record<string, string>
  body?: unknown
}

interface RoutingContext {
  controller?: string
  routeName?: string
  middleware?: readonly string[]
}

interface UserContext {
  id?: string | number
  email?: string
  name?: string
}

export interface CodeSnippetResult {
  lines: Array<{ number: number, content: string, highlight: boolean }>
}

const SENSITIVE_HEADER_PATTERN = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$|secret|token|password|api[-_]?key/i
const SENSITIVE_BODY_KEY_PATTERN = /passw(?:or)?d|secret|token|api[-_]?key|private[-_]?key|access[-_]?key|authorization|cookie|credit[-_]?card|card[-_]?number|^card$|cvv|cvc|ssn/i
const SENSITIVE_QUERY_KEY_PATTERN = /^(?:key|code|sig|signature|auth)$|passw(?:or)?d|secret|token|api[-_]?key|private[-_]?key|access[-_]?key|authorization/i

export function redactSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}

  for (const [key, value] of Object.entries(headers)) {
    out[key] = SENSITIVE_HEADER_PATTERN.test(key) ? '[REDACTED]' : value
  }

  return out
}

export function redactSensitiveQueryParams(params: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}

  for (const [key, value] of Object.entries(params)) {
    out[key] = SENSITIVE_QUERY_KEY_PATTERN.test(key) ? '[REDACTED]' : value
  }

  return out
}

export function redactSensitiveUrl(rawUrl: string): string {
  if (!rawUrl || !rawUrl.includes('?'))
    return rawUrl

  try {
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl)
    const parsed = new URL(rawUrl, 'http://localhost')
    let changed = false

    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEY_PATTERN.test(key)) {
        parsed.searchParams.set(key, '[REDACTED]')
        changed = true
      }
    }

    if (!changed)
      return rawUrl

    return hasScheme ? parsed.toString() : `${parsed.pathname}${parsed.search}${parsed.hash}`
  }
  catch {
    return rawUrl
  }
}

export function redactSensitiveData(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet<object>()): unknown {
  if (typeof value === 'bigint')
    return `${value}n`
  if (depth > 8 || value === null || typeof value !== 'object')
    return value
  if (seen.has(value))
    return '[Circular]'

  seen.add(value)

  if (Array.isArray(value)) {
    const arr = value.map(item => redactSensitiveData(item, depth + 1, seen))
    seen.delete(value)
    return arr
  }

  const out: Record<string, unknown> = {}

  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    let redactedVal: unknown

    if (SENSITIVE_BODY_KEY_PATTERN.test(key) || SENSITIVE_HEADER_PATTERN.test(key)) {
      redactedVal = '[REDACTED]'
    }
    else if (typeof val === 'string' && /^(?:url|requestUrl|href|uri)$/i.test(key) && val.includes('?')) {
      redactedVal = redactSensitiveUrl(val)
    }
    else {
      redactedVal = redactSensitiveData(val, depth + 1, seen)
    }

    Object.defineProperty(out, key, {
      value: redactedVal,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  }

  seen.delete(value)
  return out
}

export function redactRequestContext(request: RequestContext): RequestContext {
  return {
    ...request,
    url: redactSensitiveUrl(request.url),
    headers: redactSensitiveHeaders(request.headers ?? {}),
    ...(request.queryParams ? { queryParams: redactSensitiveQueryParams(request.queryParams) } : {}),
    ...(request.body !== undefined ? { body: redactSensitiveData(request.body) } : {}),
  }
}

/**
 * Build a clickable editor deep-link URL for a source file and line number.
 *
 * Supports: `vscode`, `vscode-insiders`, `cursor`, `zed`, `phpstorm`,
 * `webstorm`, `sublime`, and `idea`.
 * Falls back to `process.env.STACKS_EDITOR` and then `'vscode'`.
 */
export function buildEditorUrl(file: string, line: number = 1, editor?: string): string {
  if (!file)
    return ''

  const resolvedEditor = (editor || (typeof process !== 'undefined' ? process.env.STACKS_EDITOR : undefined) || 'vscode')
    .trim()
    .toLowerCase()
  const safeLine = Number.isFinite(line) && line > 0 ? Math.floor(line) : 1
  const normalizedPath = file.startsWith('file://') ? file.slice('file://'.length) : file
  const encodedFilePath = normalizedPath
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/')
  const pathWithLeadingSlash = encodedFilePath.startsWith('/') ? encodedFilePath : `/${encodedFilePath}`

  switch (resolvedEditor) {
    case 'vscode-insiders':
      return `vscode-insiders://file${pathWithLeadingSlash}:${safeLine}`
    case 'cursor':
      return `cursor://file${pathWithLeadingSlash}:${safeLine}`
    case 'zed':
      return `zed://file${pathWithLeadingSlash}:${safeLine}`
    case 'phpstorm':
      return `phpstorm://open?file=${encodeURIComponent(normalizedPath)}&line=${safeLine}`
    case 'webstorm':
      return `webstorm://open?file=${encodeURIComponent(normalizedPath)}&line=${safeLine}`
    case 'idea':
      return `idea://open?file=${encodeURIComponent(normalizedPath)}&line=${safeLine}`
    case 'sublime':
      return `subl://open?url=file://${pathWithLeadingSlash}&line=${safeLine}`
    case 'vscode':
    default:
      return `vscode://file${pathWithLeadingSlash}:${safeLine}`
  }
}

/**
 * Escape HTML special characters
 */
export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Read source lines around a stack frame for the code snippet panel.
 */
export function readCodeSnippet(
  filePath: string,
  line: number,
  radius: number = 6,
): CodeSnippetResult | null {
  try {
    // eslint-disable-next-line ts/no-require-imports
    const fs = require('node:fs') as typeof import('node:fs')
    if (!filePath || !fs.existsSync(filePath)) return null

    const content = fs.readFileSync(filePath, 'utf-8')
    const allLines = content.split('\n')
    const start = Math.max(0, line - radius - 1)
    const end = Math.min(allLines.length, line + radius)
    return {
      lines: allLines.slice(start, end).map((code, i) => ({
        number: start + i + 1,
        content: code,
        highlight: start + i + 1 === line,
      })),
    }
  }
  catch {
    return null
  }
}

export function renderCodeSnippet(snippet: CodeSnippetResult): string {
  return `<div class="code-block">${snippet.lines.map(l => `
    <div class="code-line${l.highlight ? ' highlight' : ''}">
      <span class="code-ln">${l.number}</span>
      <span class="code-txt">${escapeHtml(l.content || ' ')}</span>
    </div>`).join('')}
  </div>`
}

export function renderTraceFrame(frame: ParsedFrame, index: number, snippetLines: number, editor?: string): string {
  const snippet = readCodeSnippet(frame.absoluteFile, frame.line, snippetLines)
  const snippetHtml = snippet ? renderCodeSnippet(snippet) : ''
  const expanded = index === 0 ? ' expanded' : ''
  const editorUrl = buildEditorUrl(frame.absoluteFile || frame.file, frame.line, editor)
  const fileLabel = `${escapeHtml(frame.file)}:${frame.line}`
  const fileHtml = editorUrl
    ? `<a class="trace-frame-file" href="${escapeHtml(editorUrl)}" data-editor-link onclick="event.stopPropagation()">${fileLabel}</a>`
    : `<span class="trace-frame-file">${fileLabel}</span>`

  return `<div class="trace-frame${expanded}" data-frame>
    <div class="trace-frame-header" onclick="this.parentElement.classList.toggle('expanded')">
      <span class="trace-frame-fn">${escapeHtml(frame.function || '<anonymous>')}</span>
      ${fileHtml}
    </div>
    ${snippetHtml ? `<div class="trace-frame-body">${snippetHtml}</div>` : ''}
  </div>`
}

export function renderVendorGroup(frames: ParsedFrame[], snippetLines: number, editor?: string): string {
  const count = frames.length
  const label = count === 1 ? '1 framework frame' : `${count} framework frames`
  const inner = frames.map((f, i) => renderTraceFrame(f, i + 1, snippetLines, editor)).join('')

  return `<div class="trace-vendor" data-vendor-group>
    <div class="trace-vendor-toggle" onclick="this.parentElement.classList.toggle('expanded')">
      <span>${escapeHtml(label)}</span>
    </div>
    <div class="trace-vendor-frames">${inner}</div>
  </div>`
}

export function groupTraceFrames(frames: ParsedFrame[]): Array<ParsedFrame | ParsedFrame[]> {
  const groups: Array<ParsedFrame | ParsedFrame[]> = []
  let vendorBatch: ParsedFrame[] = []

  const flushVendor = () => {
    if (vendorBatch.length > 0) {
      groups.push(vendorBatch.length === 1 ? vendorBatch[0]! : [...vendorBatch])
      vendorBatch = []
    }
  }

  for (const frame of frames) {
    if (frame.isFramework) {
      vendorBatch.push(frame)
    }
    else {
      flushVendor()
      groups.push(frame)
    }
  }

  flushVendor()
  return groups
}

export function renderExceptionTrace(frames: ParsedFrame[], snippetLines: number, editor?: string): string {
  if (frames.length === 0) return ''

  const groups = groupTraceFrames(frames)
  const rendered = groups.map((group, i) => {
    if (Array.isArray(group)) {
      return renderVendorGroup(group, snippetLines, editor)
    }

    return renderTraceFrame(group, i, snippetLines, editor)
  }).join('')

  return `<section class="trace">
    <h2 class="trace-title">Exception trace</h2>
    ${rendered}
  </section>`
}

export function renderErrorSolutions(solutions: readonly ErrorSolution[]): string {
  if (!solutions || solutions.length === 0) return ''

  const items = solutions.map((sol) => {
    const commandHtml = sol.command
      ? `<pre class="solution-command"><code>${escapeHtml(sol.command)}</code></pre>`
      : ''
    const linksHtml = sol.links && sol.links.length > 0
      ? `<div class="solution-links">${sol.links.map(l => `<a href="${escapeHtml(l.url)}" target="_blank" rel="noreferrer noopener">${escapeHtml(l.label)} →</a>`).join(' ')}</div>`
      : ''
    return `<div class="solution-card">
      <div class="solution-title">${escapeHtml(sol.title)}</div>
      <p class="solution-description">${escapeHtml(sol.description)}</p>
      ${commandHtml}
      ${linksHtml}
    </div>`
  }).join('')

  return `<section class="solutions" data-error-solutions>${items}</section>`
}

export function renderContextTabs(opts: {
  request?: RequestContext
  routing?: RoutingContext
  user?: UserContext
  queries?: QueryInfo[]
  context?: Record<string, unknown>
  showEnvironment?: boolean
}): string {

  const tabs: Array<{ id: string, label: string, html: string }> = []

  if (opts.request) {
    const safeRequest = redactRequestContext(opts.request)
    const headerRows = Object.entries(safeRequest.headers)
      .map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(v)}</td></tr>`)
      .join('')

    tabs.push({
      id: 'headers',
      label: 'Headers',
      html: headerRows
        ? `<table class="kv-table">${headerRows}</table>`
        : '<p style="color:var(--neutral-500);font-size:0.875rem">No headers</p>',
    })

    if (safeRequest.queryParams && Object.keys(safeRequest.queryParams).length > 0) {
      const queryRows = Object.entries(safeRequest.queryParams)
        .map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(v)}</td></tr>`)
        .join('')
      tabs.push({
        id: 'query',
        label: 'Query',
        html: `<table class="kv-table">${queryRows}</table>`,
      })
    }

    const bodyContent = safeRequest.body !== undefined
      ? `<div class="json-block">${escapeHtml(JSON.stringify(safeRequest.body, null, 2))}</div>`
      : '<p style="color:var(--neutral-500);font-size:0.875rem">// No request body</p>'

    tabs.push({
      id: 'body',
      label: 'Body',
      html: bodyContent,
    })
  }

  if (opts.routing) {
    const rows = [
      opts.routing.controller ? `<tr><td>controller</td><td>${escapeHtml(opts.routing.controller)}</td></tr>` : '',
      opts.routing.routeName ? `<tr><td>route name</td><td>${escapeHtml(opts.routing.routeName)}</td></tr>` : '',
      opts.routing.middleware?.length
        ? `<tr><td>middleware</td><td>${escapeHtml(opts.routing.middleware.join(', '))}</td></tr>`
        : '',
    ].filter(Boolean).join('')

    if (rows) {
      tabs.push({
        id: 'routing',
        label: 'Routing',
        html: `<table class="kv-table">${rows}</table>`,
      })
    }
  }

  if (opts.user) {
    const rows = [
      opts.user.id !== undefined ? `<tr><td>id</td><td>${escapeHtml(String(opts.user.id))}</td></tr>` : '',
      opts.user.email ? `<tr><td>email</td><td>${escapeHtml(opts.user.email)}</td></tr>` : '',
      opts.user.name ? `<tr><td>name</td><td>${escapeHtml(opts.user.name)}</td></tr>` : '',
    ].filter(Boolean).join('')

    if (rows) {
      tabs.push({
        id: 'user',
        label: 'User',
        html: `<table class="kv-table">${rows}</table>`,
      })
    }
  }

  if (opts.context && Object.keys(opts.context).length > 0) {
    const safeContext = redactSensitiveData(opts.context) as Record<string, unknown>
    const rows = Object.entries(safeContext)
      .map(([k, v]) => {
        const display = typeof v === 'string' ? v : JSON.stringify(v)
        return `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(display ?? '')}</td></tr>`
      })
      .join('')

    tabs.push({
      id: 'context',
      label: 'Context',
      html: `<table class="kv-table">${rows}</table>`,
    })
  }

  if (opts.queries && opts.queries.length > 0) {
    tabs.push({
      id: 'queries',
      label: `Queries (${opts.queries.length})`,
      html: opts.queries.map(q => `
        <div class="query-item">
          ${escapeHtml(q.query)}
          ${q.time !== undefined ? `<div class="query-time">${q.time.toFixed(2)}ms${q.connection ? ` • ${escapeHtml(q.connection)}` : ''}</div>` : ''}
        </div>`).join(''),
    })
  }

  if (opts.showEnvironment) {
    tabs.push({
      id: 'environment',
      label: 'Environment',
      html: `<table class="kv-table">
        <tr><td>runtime</td><td>${typeof process !== 'undefined' ? escapeHtml(process.version) : 'N/A'}</td></tr>
        <tr><td>platform</td><td>${typeof process !== 'undefined' ? escapeHtml(process.platform) : 'N/A'}</td></tr>
        <tr><td>arch</td><td>${typeof process !== 'undefined' ? escapeHtml(process.arch) : 'N/A'}</td></tr>
      </table>`,
    })
  }

  if (tabs.length === 0) return ''

  const tabButtons = tabs.map((t, i) =>
    `<button class="context-tab${i === 0 ? ' active' : ''}" data-tab="${t.id}" type="button">${escapeHtml(t.label)}</button>`,
  ).join('')

  const panels = tabs.map((t, i) =>
    `<div class="context-panel${i === 0 ? ' active' : ''}" data-panel="${t.id}">${t.html}</div>`,
  ).join('')

  return `<section class="context">
    <div class="context-tabs">${tabButtons}</div>
    ${panels}
  </section>`
}

export function buildErrorMarkdown(opts: {
  statusTitle: string
  errorName: string
  errorMessage: string
  status: number
  file?: string
  line?: number
  request?: RequestContext
  routing?: RoutingContext
  user?: UserContext
  queries?: QueryInfo[]
  context?: Record<string, unknown>
  solutions?: ErrorSolution[]
  framework?: { name: string, version?: string }
  frames: ParsedFrame[]
}): string {

  const lines: string[] = [
    `# ${opts.statusTitle}`,
    '',
    `## ${opts.errorName}`,
    '',
    opts.errorMessage,
    '',
  ]

  if (opts.file) {
    lines.push(`**${opts.file}${opts.line ? `:${opts.line}` : ''}**`, '')
  }

  if (opts.framework) {
    lines.push(`**${opts.framework.name.toUpperCase()}** ${opts.framework.version ?? ''}`.trim(), '')
  }

  lines.push(`**${opts.status}**`, '')

  if (opts.request) {
    const safeRequest = redactRequestContext(opts.request)
    lines.push(`\`${safeRequest.method}\` ${safeRequest.url}`, '')

    const headerEntries = Object.entries(safeRequest.headers)

    if (headerEntries.length > 0) {
      lines.push('## Request headers', '')

      for (const [key, value] of headerEntries) {
        lines.push(`- **${key}**: \`${value}\``)
      }

      lines.push('')
    }

    if (safeRequest.queryParams && Object.keys(safeRequest.queryParams).length > 0) {
      lines.push('## Query parameters', '')

      for (const [key, value] of Object.entries(safeRequest.queryParams)) {
        lines.push(`- **${key}**: \`${value}\``)
      }

      lines.push('')
    }

    if (safeRequest.body !== undefined) {
      lines.push('## Request body', '', '```json', JSON.stringify(safeRequest.body, null, 2), '```', '')
    }
  }

  if (opts.routing && (opts.routing.controller || opts.routing.routeName || opts.routing.middleware?.length)) {
    lines.push('## Routing', '')
    if (opts.routing.controller) lines.push(`- **Controller**: \`${opts.routing.controller}\``)
    if (opts.routing.routeName) lines.push(`- **Route name**: \`${opts.routing.routeName}\``)
    if (opts.routing.middleware?.length) lines.push(`- **Middleware**: ${opts.routing.middleware.map(m => `\`${m}\``).join(', ')}`)
    lines.push('')
  }

  if (opts.user && (opts.user.id !== undefined || opts.user.email || opts.user.name)) {
    lines.push('## User', '')
    if (opts.user.id !== undefined) lines.push(`- **ID**: \`${opts.user.id}\``)
    if (opts.user.name) lines.push(`- **Name**: ${opts.user.name}`)
    if (opts.user.email) lines.push(`- **Email**: ${opts.user.email}`)
    lines.push('')
  }

  if (opts.context && Object.keys(opts.context).length > 0) {
    const redactedCtx = redactSensitiveData(opts.context) as Record<string, unknown>
    lines.push('## Context', '')

    for (const [key, value] of Object.entries(redactedCtx)) {
      const rendered = typeof value === 'string' ? value : JSON.stringify(value)
      lines.push(`- **${key}**: \`${rendered}\``)
    }

    lines.push('')
  }

  if (opts.queries && opts.queries.length > 0) {
    lines.push(`## SQL Queries (${opts.queries.length})`, '')

    for (const q of opts.queries.slice(0, 50)) {
      const meta = [
        q.connection ? q.connection : undefined,
        q.time !== undefined ? `${q.time.toFixed(2)}ms` : undefined,
      ].filter(Boolean).join(' • ')
      lines.push(`- \`${q.query}\`${meta ? ` (${meta})` : ''}`)
    }

    lines.push('')
  }

  if (opts.solutions && opts.solutions.length > 0) {
    lines.push('## Suggested Solutions', '')

    for (const sol of opts.solutions) {
      lines.push(`### ${sol.title}`, '', sol.description, '')

      if (sol.command) {
        lines.push('```sh', sol.command, '```', '')
      }
    }
  }

  if (opts.frames.length > 0) {
    lines.push('## Exception trace', '')

    for (const frame of opts.frames.slice(0, 20)) {
      lines.push(`\`${frame.function || '<anonymous>'}\` - ${frame.file}:${frame.line}`)
    }
  }

  return lines.join('\n')
}

export const ERROR_PAGE_SCRIPT = `
function initErrorPage() {
  const copyBtn = document.getElementById('copy-markdown');
  const markdown = document.getElementById('error-markdown');
  if (copyBtn && markdown) {
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(markdown.textContent || '');
        copyBtn.textContent = 'Copied!';
        copyBtn.classList.add('copied');
        setTimeout(() => {
          copyBtn.textContent = 'Copy as Markdown';
          copyBtn.classList.remove('copied');
        }, 2000);
      } catch {
        copyBtn.textContent = 'Copy failed';
      }
    });
  }

  document.querySelectorAll('.context-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      const id = tab.getAttribute('data-tab');
      document.querySelectorAll('.context-tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.context-panel').forEach(p => p.classList.remove('active'));
      tab.classList.add('active');
      const panel = document.querySelector('[data-panel="' + id + '"]');
      if (panel) panel.classList.add('active');
    });
  });
}
document.addEventListener('DOMContentLoaded', initErrorPage);
`

export function wrapErrorPage(body: string, markdown: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>${ERROR_PAGE_CSS}</style>
</head>
<body>
  <div class="page">
    ${body}
  </div>
  <script id="error-markdown" type="text/plain">${escapeHtml(markdown)}</script>
  <script>${ERROR_PAGE_SCRIPT}</script>
</body>
</html>`
}
