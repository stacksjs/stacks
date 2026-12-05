import type {
  ErrorPageConfig,
  HttpStatusCode,
  QueryInfo,
  RequestContext,
  RoutingContext,
  UserContext,
} from './error-page'
import type { ErrorSolution } from './solutions'
import { HTTP_ERRORS as HTTP_ERROR_MAP, isFrameworkFrame, renderHttpErrorHints } from './error-page'
import { highlightSnippet, languageForFile } from './error-page-highlighter'
import { buildEditorUrl, buildErrorMarkdown, escapeHtml, readCodeSnippet, type ParsedFrame } from './error-page-template'
import { resolveErrorSolutions } from './solutions'

export interface FrameViewModel {
  function: string
  file: string
  line: number
  editorUrl: string
  expanded: boolean
  hasCode: boolean
  codeHtml: string
  isVendor: boolean
}

export interface TraceGroupViewModel {
  type: 'frame' | 'vendor'
  frames: FrameViewModel[]
  vendorCount: number
}

export interface KeyValueRow {
  key: string
  value: string
}

export interface ErrorPageViewModel {
  pageTitle: string
  statusTitle: string
  markdownJson: string
  exceptionClass: string
  message: string
  fileLine: string
  topFrameEditorUrl: string
  statusCode: number
  errorCode: string
  frameworkLabel: string
  frameworkVersion: string
  runtimeLabel: string
  runtimeVersion: string
  requestMethod: string
  requestUrl: string
  hasRequest: boolean
  hintsHtml: string
  solutions: ErrorSolution[]
  hasSolutions: boolean
  traceGroups: TraceGroupViewModel[]
  queries: Array<{ connection: string, sql: string, sqlHtml: string, time: string }>
  queryCount: number
  headers: KeyValueRow[]
  bodyContent: string
  routing: KeyValueRow[]
  routeParamsJson: string
  userRows: KeyValueRow[]
  contextRows: KeyValueRow[]
  environmentRows: KeyValueRow[]
  hasUser: boolean
  hasContext: boolean
  hasEnvironment: boolean
  hasQueries: boolean
  hasHeaders: boolean
  hasBody: boolean
  hasRouting: boolean
  hasRouteParams: boolean
  highlightCss: string
  enableCopyMarkdown: boolean
}

function parseStackTrace(stack: string | undefined, basePaths?: string[], options: { includeFrameworkFrames?: boolean } = {}): ParsedFrame[] {
  if (!stack) return []

  const lines = stack.split('\n').slice(1)
  const frames: ParsedFrame[] = []
  const includeAll = options.includeFrameworkFrames === true

  for (const line of lines) {
    const match = line.match(/^\s*at\s+(?:(.+?)\s+\()?(.+?):(\d+):(\d+)\)?$/)
    if (match) {
      let file = match[2]
      if (file === undefined) continue
      const original = file
      const isFramework = isFrameworkFrame(original)
      if (basePaths) {
        for (const basePath of basePaths) {
          if (file.startsWith(basePath)) {
            file = file.slice(basePath.length + 1)
            break
          }
        }
      }
      if (!includeAll && isFramework) continue
      frames.push({
        function: match[1] || '<anonymous>',
        file,
        absoluteFile: original,
        isFramework,
        line: parseInt(match[3] ?? '0', 10),
        column: parseInt(match[4] ?? '0', 10),
      })
    }
  }

  if (!includeAll && frames.length === 0) {
    return parseStackTrace(stack, basePaths, { includeFrameworkFrames: true })
  }

  return frames
}

function groupFrames(frames: ParsedFrame[]): Array<ParsedFrame | ParsedFrame[]> {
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

async function buildFrameView(frame: ParsedFrame, index: number, snippetLines: number, editor?: string): Promise<FrameViewModel> {
  const snippet = readCodeSnippet(frame.absoluteFile, frame.line, snippetLines)
  let codeHtml = ''
  if (snippet) {
    const code = snippet.lines.map(l => l.content).join('\n')
    const startingLine = snippet.lines[0]?.number ?? frame.line
    const highlighted = await highlightSnippet(code, frame.file, frame.line, startingLine)
    codeHtml = highlighted.html
  }

  return {
    function: frame.function || '<anonymous>',
    file: frame.file,
    line: frame.line,
    editorUrl: buildEditorUrl(frame.absoluteFile || frame.file, frame.line, editor),
    expanded: index === 0,
    hasCode: codeHtml.length > 0,
    codeHtml,
    isVendor: frame.isFramework,
  }
}

const SENSITIVE_HEADER_PATTERN = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$|secret|token|password|api[-_]?key/i
const SENSITIVE_BODY_KEY_PATTERN = /passw(?:or)?d|secret|token|api[-_]?key|private[-_]?key|authorization|credit[-_]?card|card[-_]?number|cvv|cvc|ssn/i
const SENSITIVE_QUERY_KEY_PATTERN = /^(?:key|code|sig|signature|auth)$|passw(?:or)?d|secret|token|api[-_]?key|private[-_]?key|access[-_]?key|authorization/i

function redactSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    out[key] = SENSITIVE_HEADER_PATTERN.test(key) ? '[REDACTED]' : value
  }
  return out
}

function redactSensitiveQueryParams(params: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(params)) {
    out[key] = SENSITIVE_QUERY_KEY_PATTERN.test(key) ? '[REDACTED]' : value
  }
  return out
}

function redactSensitiveUrl(rawUrl: string): string {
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

function redactSensitiveBody(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'bigint')
    return `${value}n`
  if (depth > 8 || value === null || typeof value !== 'object')
    return value
  if (seen.has(value))
    return '[Circular]'
  seen.add(value)
  if (Array.isArray(value)) {
    const arr = value.map(item => redactSensitiveBody(item, depth + 1, seen))
    seen.delete(value)
    return arr
  }
  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    Object.defineProperty(out, key, {
      value: SENSITIVE_BODY_KEY_PATTERN.test(key)
        ? '[REDACTED]'
        : redactSensitiveBody(val, depth + 1, seen),
      writable: true,
      enumerable: true,
      configurable: true,
    })
  }
  seen.delete(value)
  return out
}

/**
 * Read visible (non-hidden) keys from the `@stacksjs/utils` `Context` facade
 * via its process-global symbols (never reading `hidden` keys).
 */
export function readVisibleContext(): Record<string, unknown> {
  try {
    const g = globalThis as Record<symbol, unknown>
    const storage = g[Symbol.for('stacks.utils.contextStorage')] as
      | { getStore: () => { data?: Record<string, unknown> } | undefined }
      | undefined
    const scoped = storage?.getStore?.()
    const data = scoped
      ? scoped.data
      : (g[Symbol.for('stacks.utils.contextFallback')] as { data?: Record<string, unknown> } | undefined)?.data
    if (!data || typeof data !== 'object')
      return {}
    return { ...data }
  }
  catch {
    return {}
  }
}

function formatContextValue(val: unknown): string {
  if (typeof val === 'string') return val
  if (val === null || val === undefined) return String(val)
  try {
    return JSON.stringify(val)
  }
  catch {
    return String(val)
  }
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

export async function buildErrorPageViewModel(opts: {
  error: Error
  status: number
  config: ErrorPageConfig
  framework?: { name: string, version?: string }
  request?: RequestContext
  routing?: RoutingContext
  user?: UserContext
  queries?: QueryInfo[]
  context?: Record<string, unknown>
}): Promise<ErrorPageViewModel> {
  const { error, status, config } = opts
  const editor = config.editor
  const httpInfo = HTTP_ERROR_MAP[status as HttpStatusCode]
  const statusTitle = httpInfo?.title ?? 'Error'
  const frames = parseStackTrace(error.stack, config.basePaths, {
    includeFrameworkFrames: config.showFrameworkFrames === true,
  })
  const topFrame = frames[0]
  const runtimeVersion = typeof process !== 'undefined' ? process.version.replace(/^v/, '') : ''
  const runtimeLabel = typeof process !== 'undefined' && process.versions.bun ? 'BUN' : 'NODE'
  const errorCode = (error as Error & { code?: string | number }).code

  const traceGroups: TraceGroupViewModel[] = []
  let frameIndex = 0
  for (const group of groupFrames(frames)) {
    if (Array.isArray(group)) {
      const vendorFrames = await Promise.all(
        group.map((f, i) => buildFrameView(f, frameIndex + i, config.snippetLines ?? 8, editor)),
      )
      traceGroups.push({ type: 'vendor', frames: vendorFrames, vendorCount: vendorFrames.length })
      frameIndex += vendorFrames.length
    }
    else {
      traceGroups.push({
        type: 'frame',
        frames: [await buildFrameView(group, frameIndex, config.snippetLines ?? 8, editor)],
        vendorCount: 0,
      })
      frameIndex += 1
    }
  }

  const redactedRequest: RequestContext | undefined = opts.request
    ? {
        ...opts.request,
        url: redactSensitiveUrl(opts.request.url),
        headers: redactSensitiveHeaders(opts.request.headers),
        ...(opts.request.queryParams ? { queryParams: redactSensitiveQueryParams(opts.request.queryParams) } : {}),
        ...(opts.request.body !== undefined ? { body: redactSensitiveBody(opts.request.body) } : {}),
      }
    : undefined

  const headers: KeyValueRow[] = redactedRequest
    ? Object.entries(redactedRequest.headers).map(([key, value]) => ({ key, value }))
    : []

  const routing: KeyValueRow[] = []
  if (opts.routing?.controller) routing.push({ key: 'controller', value: opts.routing.controller })
  if (opts.routing?.routeName) routing.push({ key: 'route name', value: opts.routing.routeName })
  if (opts.routing?.middleware?.length) {
    routing.push({ key: 'middleware', value: opts.routing.middleware.join(', ') })
  }

  const userRows: KeyValueRow[] = []
  if (opts.user?.id !== undefined) userRows.push({ key: 'id', value: String(opts.user.id) })
  if (opts.user?.email) userRows.push({ key: 'email', value: opts.user.email })
  if (opts.user?.name) userRows.push({ key: 'name', value: opts.user.name })

  const mergedContext = redactSensitiveBody({
    ...readVisibleContext(),
    ...(opts.context ?? {}),
  }) as Record<string, unknown>

  const contextRows: KeyValueRow[] = Object.entries(mergedContext)
    .map(([key, value]) => ({ key, value: formatContextValue(value) }))

  const environmentRows: KeyValueRow[] = config.showEnvironment && typeof process !== 'undefined'
    ? [
        { key: 'runtime', value: process.version },
        { key: 'platform', value: process.platform },
        { key: 'arch', value: process.arch },
      ]
    : []

  const queries = (opts.queries ?? []).slice(0, 100).map(q => ({
    connection: q.connection ?? 'default',
    sql: q.query,
    sqlHtml: escapeHtml(q.query),
    time: q.time !== undefined ? q.time.toFixed(2) : '0.00',
  }))

  const solutions = resolveErrorSolutions(error)

  const bodyContent = redactedRequest?.body
    ? JSON.stringify(redactedRequest.body, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v), 2)
    : '// No request body'

  const routeParamsJson = redactedRequest?.queryParams && Object.keys(redactedRequest.queryParams).length > 0
    ? JSON.stringify(redactedRequest.queryParams, null, 2)
    : ''

  const markdown = buildErrorMarkdown({
    statusTitle,
    errorName: error.name || 'Error',
    errorMessage: error.message,
    status,
    file: topFrame?.file,
    line: topFrame?.line,
    request: redactedRequest,
    routing: opts.routing,
    user: opts.user,
    queries: opts.queries,
    context: Object.keys(mergedContext).length > 0 ? mergedContext : undefined,
    solutions,
    framework: opts.framework,
    frames,
  })

  const { getSharedHighlighterCss } = await import('./error-page-highlighter')

  return {
    pageTitle: statusTitle,
    statusTitle,
    markdownJson: safeInlineJson(markdown),
    exceptionClass: error.name || 'Error',
    message: error.message,
    fileLine: topFrame ? `${topFrame.file}:${topFrame.line}` : '',
    topFrameEditorUrl: topFrame ? buildEditorUrl(topFrame.absoluteFile || topFrame.file, topFrame.line, editor) : '',
    statusCode: status,
    errorCode: errorCode !== undefined ? String(errorCode) : '0',
    frameworkLabel: opts.framework?.name?.toUpperCase() ?? 'STACKS',
    frameworkVersion: opts.framework?.version ?? '',
    runtimeLabel,
    runtimeVersion,
    requestMethod: redactedRequest?.method ?? 'GET',
    requestUrl: redactedRequest?.url ?? '',
    hasRequest: !!opts.request,
    hintsHtml: renderHttpErrorHints(status),
    solutions,
    hasSolutions: solutions.length > 0,
    traceGroups,
    queries,
    queryCount: queries.length,
    headers,
    bodyContent,
    routing,
    routeParamsJson,
    userRows,
    contextRows,
    environmentRows,
    hasUser: userRows.length > 0,
    hasContext: contextRows.length > 0,
    hasEnvironment: environmentRows.length > 0,
    hasQueries: queries.length > 0 && config.showQueries !== false,
    hasHeaders: headers.length > 0 && config.showRequest !== false,
    hasBody: config.showRequest !== false,
    hasRouting: routing.length > 0,
    hasRouteParams: routeParamsJson.length > 0,
    highlightCss: getSharedHighlighterCss(),
    enableCopyMarkdown: config.enableCopyMarkdown !== false,
  }
}

// Re-export for tests
export { buildEditorUrl, parseStackTrace, groupFrames, languageForFile }
