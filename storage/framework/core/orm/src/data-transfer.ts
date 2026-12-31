/**
 * Streaming Model Exports & Bulk Imports.
 *
 * - `exportRecordsStream` / `exportModelStream`: constant-memory `ReadableStream<Uint8Array>`
 *   exporters for CSV, TSV, and NDJSON with RFC 4180 quoting, spreadsheet formula-injection
 *   neutralization, optional UTF-8 BOM, custom column headers, and row transforms.
 * - `importRecordsStream`: incremental streaming parser + per-row transform/validation +
 *   chunked batch insert/upsert + progress callback + downloadable error CSV formatter.
 */

export type DataTransferFormat = 'csv' | 'tsv' | 'ndjson'

export interface ExportColumnSpec {
  key: string
  header?: string
}

export interface ExportRecordsOptions<TRow = Record<string, unknown>> {
  /** Output format. Defaults to `'csv'`. */
  format?: DataTransferFormat
  /** Explicit columns (key strings or `{ key, header }` descriptors). Inferred from first row when omitted. */
  columns?: ReadonlyArray<string | ExportColumnSpec>
  /** Custom header labels keyed by column key (overrides `columns` key label). */
  headers?: Readonly<Record<string, string>>
  /** Whether to emit the header row for CSV/TSV. Defaults to `true`. */
  includeHeader?: boolean
  /** Prepend a UTF-8 BOM (`0xEF 0xBB 0xBF`) for Excel compatibility. Defaults to `false`. */
  bom?: boolean
  /**
   * Neutralize spreadsheet formula injection by prefixing string values that begin
   * with `=`, `+`, `-`, `@`, `\t`, or `\r` with a leading `'`. Defaults to `true`.
   */
  neutralizeFormulas?: boolean
  /** Line ending for CSV/TSV (`\r\n` per RFC 4180 by default). NDJSON always uses `\n`. */
  lineEnding?: '\r\n' | '\n'
  /** Optional per-row mapper. Returning `null` or `undefined` skips the row. */
  transform?: (row: TRow, index: number) => Record<string, unknown> | null | undefined | Promise<Record<string, unknown> | null | undefined>
  /** Optional progress callback invoked per exported record. */
  onProgress?: (progress: { exported: number }) => void | Promise<void>
}

export interface ExportModelOptions<
  TRow = Record<string, unknown>,
  TQuery = { lazyById?: (chunkSize?: number, column?: string) => AsyncIterable<TRow>, [key: string]: unknown },
> extends ExportRecordsOptions<TRow> {
  /** Number of rows fetched per `lazyById()` chunk. Defaults to `500`. */
  chunkSize?: number
  /** Primary/cursor column passed to `lazyById()`. Defaults to `'id'`. */
  idColumn?: string
  /** Optional query customization hook (e.g. `q => q.where('active', true)`). */
  query?: (qb: TQuery) => unknown
}

export interface ImportProgress {
  processed: number
  imported: number
  skipped: number
  failed: number
  total?: number
  percent?: number
}

export interface ImportRowError {
  row: number
  errors: string[]
  raw: Record<string, unknown> | string
}

export interface ImportResult {
  totalRows: number
  imported: number
  skipped: number
  failed: number
  errors: ImportRowError[]
}

export type ImportValidationResult =
  | boolean
  | string
  | string[]
  | { valid: boolean, errors?: string[] | Record<string, string[] | string> }

export interface ImportSchemaLike {
  validate: (value: unknown) => { valid: boolean, errors?: unknown } | Promise<{ valid: boolean, errors?: unknown }>
}

export interface ImportModelTarget {
  create?: (data: Record<string, unknown>) => unknown
  createMany?: (rows: Record<string, unknown>[]) => unknown
  upsert?: (rows: Record<string, unknown>[], uniqueBy: string | readonly string[], updateColumns?: readonly string[]) => unknown
}

export interface ImportRecordsOptions {
  /** Input format. Defaults to `'csv'`. */
  format?: DataTransferFormat
  /** Whether the first CSV/TSV row is a header row. Defaults to `true`. */
  hasHeader?: boolean
  /** Explicit column names (required if `hasHeader: false`; overrides header names if provided). */
  columns?: readonly string[]
  /** Trim whitespace around parsed CSV/TSV header names. Defaults to `true`. */
  trimHeaders?: boolean
  /** Skip completely blank lines. Defaults to `true`. */
  skipEmptyLines?: boolean
  /** Per-row transformer. Returning `null` or `undefined` skips the row. */
  transform?: (row: Record<string, unknown>, rowNumber: number) => Record<string, unknown> | null | undefined | Promise<Record<string, unknown> | null | undefined>
  /** Per-row validator callback. */
  validate?: (row: Record<string, unknown>, rowNumber: number) => ImportValidationResult | Promise<ImportValidationResult>
  /** Optional `@stacksjs/validation`-compatible schema object. */
  schema?: ImportSchemaLike
  /** Target Stacks model to insert/upsert into. */
  model?: ImportModelTarget
  /** Unique key(s) for `model.upsert(...)`. When omitted, uses `createMany` / `create`. */
  upsertBy?: string | readonly string[]
  /** Columns to update on conflict when `upsertBy` is specified. */
  updateColumns?: readonly string[]
  /** Custom batch persistence handler (used instead of `model` when provided). */
  insertBatch?: (rows: Record<string, unknown>[]) => number | void | Promise<number | void>
  /** Number of valid rows written per batch. Defaults to `100`. */
  batchSize?: number
  /** When a model batch insert fails, retry rows individually to isolate bad rows. Defaults to `true`. */
  fallbackRowByRow?: boolean
  /** Optional total row estimate for computing `percent` in `onProgress`. */
  totalRowsEstimate?: number
  /** Progress callback (compatible with `@stacksjs/queue` `setJobProgress`). */
  onProgress?: (progress: ImportProgress) => void | Promise<void>
}

export type ImportInput =
  | ReadableStream<Uint8Array | string>
  | AsyncIterable<Uint8Array | string>
  | Iterable<Uint8Array | string>
  | Uint8Array
  | string

// eslint-disable-next-line no-control-regex
const FORMULA_INJECTION_RE = /^(?:[\s\u0000-\u001F]*[=+\-@]|[\t\r])/
const UTF8_BOM = new Uint8Array([0xEF, 0xBB, 0xBF])

function extractPlainRecord(row: unknown): Record<string, unknown> {
  if (!row || typeof row !== 'object') return {}

  const candidate = row as {
    toJSON?: () => unknown
    _attributes?: Record<string, unknown>
    _definition?: { attributes?: Record<string, { hidden?: boolean }>, hidden?: string[] }
  }
  // Prefer toJSON() FIRST so hidden attributes (`password`, `two_factor_secret`, API keys),
  // casts, and serialization rules are always respected on exports.
  if (typeof candidate.toJSON === 'function') {
    const json = candidate.toJSON()
    if (json && typeof json === 'object' && !Array.isArray(json)) {
      return { ...(json as Record<string, unknown>) }
    }
  }

  if (candidate._attributes && typeof candidate._attributes === 'object') {
    const out: Record<string, unknown> = { ...candidate._attributes }
    const def = candidate._definition

    if (def?.attributes) {
      for (const [name, meta] of Object.entries(def.attributes)) {
        if (meta?.hidden) {
          delete out[name]
          const snake = name.replace(/[A-Z]/g, ch => `_${ch.toLowerCase()}`)
          delete out[snake]
        }
      }
    }

    if (Array.isArray(def?.hidden)) {
      for (const name of def.hidden) {
        delete out[name]
      }
    }

    return out
  }

  return { ...(row as Record<string, unknown>) }
}

/**
 * Neutralize spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r` prefix)
 * on string cells before writing to CSV/TSV.
 */
export function neutralizeFormulaCell(value: string): string {
  return FORMULA_INJECTION_RE.test(value) ? `'${value}` : value
}

/**
 * Format a single CSV/TSV cell according to RFC 4180 with optional formula neutralization.
 */
export function formatDelimitedCell(
  value: unknown,
  delimiter: ',' | '\t' = ',',
  neutralizeFormulas = true,
): string {
  if (value === null || value === undefined) return ''

  let text: string
  let isNumericOrBoolean = false

  if (typeof value === 'string') {
    text = value
  }
  else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    text = String(value)
    isNumericOrBoolean = true
  }
  else if (value instanceof Date) {
    text = value.toISOString()
  }
  else if (typeof value === 'object') {
    text = JSON.stringify(value)
  }
  else {
    text = String(value)
  }

  if (neutralizeFormulas && !isNumericOrBoolean) {
    text = neutralizeFormulaCell(text)
  }

  if (text.includes(delimiter) || text.includes('"') || text.includes('\r') || text.includes('\n')) {
    return `"${text.replace(/"/g, '""')}"`
  }

  return text
}

function normalizeExportColumns(
  columns: ReadonlyArray<string | ExportColumnSpec> | undefined,
  headers: Readonly<Record<string, string>> | undefined,
  sampleRow?: Record<string, unknown>,
): Array<{ key: string, header: string }> {
  if (columns && columns.length > 0) {
    return columns.map((col) => {
      if (typeof col === 'string') {
        return { key: col, header: headers?.[col] ?? col }
      }

      return { key: col.key, header: col.header ?? headers?.[col.key] ?? col.key }
    })
  }
  if (!sampleRow) return []
  return Object.keys(sampleRow).map(key => ({ key, header: headers?.[key] ?? key }))
}

function toAsyncIterator<T>(source: AsyncIterable<T> | Iterable<T>): AsyncIterator<T> {
  if (Symbol.asyncIterator in source && typeof (source as AsyncIterable<T>)[Symbol.asyncIterator] === 'function') {
    return (source as AsyncIterable<T>)[Symbol.asyncIterator]()
  }

  const syncIter = (source as Iterable<T>)[Symbol.iterator]()
  return {
    next: async () => syncIter.next(),
    return: async (val?: unknown) => (syncIter.return ? syncIter.return(val as never) : { value: undefined, done: true }),
  }
}

/**
 * Stream records from any `AsyncIterable` or `Iterable` as a Web Standard
 * `ReadableStream<Uint8Array>` in `'csv'`, `'tsv'`, or `'ndjson'` format
 * with constant memory usage.
 */
export function exportRecordsStream<TRow = Record<string, unknown>>(
  source: AsyncIterable<TRow> | Iterable<TRow>,
  options: ExportRecordsOptions<TRow> = {},
): ReadableStream<Uint8Array> {
  const format: DataTransferFormat = options.format ?? 'csv'
  const delimiter: ',' | '\t' = format === 'tsv' ? '\t' : ','
  const includeHeader = options.includeHeader !== false
  const bom = options.bom === true
  const neutralizeFormulas = options.neutralizeFormulas !== false
  const lineEnding = format === 'ndjson' ? '\n' : (options.lineEnding ?? '\r\n')
  const encoder = new TextEncoder()

  let iterator: AsyncIterator<TRow> | null = null
  let resolvedColumns: Array<{ key: string, header: string }> | null = options.columns
    ? normalizeExportColumns(options.columns, options.headers)
    : null
  let bomSent = false
  let headerSent = false
  let rowIndex = 0
  let exportedCount = 0

  const emitBytes = (controller: ReadableStreamDefaultController<Uint8Array>, text: string): void => {
    const encoded = encoder.encode(text)

    if (bom && !bomSent) {
      bomSent = true
      const combined = new Uint8Array(UTF8_BOM.byteLength + encoded.byteLength)
      combined.set(UTF8_BOM, 0)
      combined.set(encoded, UTF8_BOM.byteLength)
      controller.enqueue(combined)
      return
    }

    controller.enqueue(encoded)
  }

  return new ReadableStream<Uint8Array>({
    start() {
      iterator = toAsyncIterator(source)
    },
    async pull(controller) {
      try {
        while (true) {
          const step = await iterator!.next()

          if (step.done) {
            // If explicit columns were supplied and dataset was empty, still emit header row if requested.
            if (format !== 'ndjson' && includeHeader && !headerSent && resolvedColumns && resolvedColumns.length > 0) {
              headerSent = true
              const headerLine = resolvedColumns
                .map(c => formatDelimitedCell(c.header, delimiter, neutralizeFormulas))
                .join(delimiter) + lineEnding
              emitBytes(controller, headerLine)
            }
            else if (bom && !bomSent) {
              bomSent = true
              controller.enqueue(UTF8_BOM)
            }

            controller.close()
            return
          }

          const currentIndex = rowIndex++
          const transformed = options.transform
            ? await options.transform(step.value, currentIndex)
            : extractPlainRecord(step.value)

          if (transformed === null || transformed === undefined) {
            continue
          }

          if (format === 'ndjson') {
            emitBytes(controller, `${JSON.stringify(transformed)}\n`)
            exportedCount++
            if (options.onProgress) await options.onProgress({ exported: exportedCount })
            return
          }

          if (!resolvedColumns) {
            resolvedColumns = normalizeExportColumns(options.columns, options.headers, transformed)
          }

          let chunk = ''

          if (includeHeader && !headerSent) {
            headerSent = true
            chunk += resolvedColumns
              .map(c => formatDelimitedCell(c.header, delimiter, neutralizeFormulas))
              .join(delimiter) + lineEnding
          }

          chunk += resolvedColumns
            .map(c => formatDelimitedCell(transformed[c.key], delimiter, neutralizeFormulas))
            .join(delimiter) + lineEnding

          emitBytes(controller, chunk)
          exportedCount++
          if (options.onProgress) await options.onProgress({ exported: exportedCount })
          return
        }
      }
      catch (err) {
        controller.error(err)
      }
    },
    async cancel() {
      await iterator?.return?.()
    },
  })
}

/**
 * Stream rows directly from a Stacks Model (or query builder) using `lazyById()`
 * with constant memory, ready to pass into `new Response(stream)` or `Storage.putStream(...)`.
 */
export function exportModelStream<
  TRow = Record<string, unknown>,
  TQuery = { lazyById?: (chunkSize?: number, column?: string) => AsyncIterable<TRow>, [key: string]: unknown },
>(
  modelOrQuery: {
    lazyById?: (chunkSize?: number, column?: string) => AsyncIterable<TRow>
    query?: () => TQuery
  },
  options: ExportModelOptions<TRow, TQuery> = {},
): ReadableStream<Uint8Array> {
  const chunkSize = options.chunkSize ?? 500
  const idColumn = options.idColumn

  let target: { lazyById?: (chunkSize?: number, column?: string) => AsyncIterable<TRow> } = modelOrQuery

  if (options.query) {
    const qb = (typeof modelOrQuery.query === 'function' ? modelOrQuery.query() : modelOrQuery) as TQuery
    target = options.query(qb) as { lazyById?: (chunkSize?: number, column?: string) => AsyncIterable<TRow> }
  }

  if (!target || typeof target.lazyById !== 'function') {
    throw new TypeError('[orm/data-transfer] exportModelStream requires a Model or query builder with lazyById()')
  }

  const iterable: AsyncIterable<TRow> = idColumn
    ? target.lazyById(chunkSize, idColumn)
    : target.lazyById(chunkSize)

  return exportRecordsStream<TRow>(iterable, options)
}

/**
 * Incremental RFC 4180 CSV/TSV parser that safely handles arbitrary chunk boundaries,
 * quoted multiline fields, escaped quotes (`""`), and UTF-8 BOMs.
 */
class IncrementalDelimitedParser {
  private readonly delimiter: string
  private state: 'START_FIELD' | 'UNQUOTED' | 'QUOTED' | 'QUOTE_IN_QUOTED' | 'AFTER_CR' = 'START_FIELD'
  private field = ''
  private row: string[] = []
  private hasDataInRow = false
  private firstChunk = true

  constructor(delimiter: ',' | '\t') {
    this.delimiter = delimiter
  }

  push(chunk: string): string[][] {
    const rows: string[][] = []
    let text = chunk

    if (this.firstChunk) {
      this.firstChunk = false
      if (text.startsWith('\uFEFF')) text = text.slice(1)
    }

    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!

      if (this.state === 'AFTER_CR') {
        this.state = 'START_FIELD'
        if (ch === '\n') continue
        // Not a LF after CR — fall through to process `ch` in START_FIELD.
      }

      if (this.state === 'START_FIELD') {
        if (ch === '"') {
          this.state = 'QUOTED'
          this.hasDataInRow = true
        }
        else if (ch === this.delimiter) {
          this.row.push('')
          this.hasDataInRow = true
        }
        else if (ch === '\r') {
          if (this.hasDataInRow) {
            this.row.push('')
            rows.push(this.row)
            this.row = []
            this.hasDataInRow = false
          }
          else {
            rows.push([])
          }

          this.state = 'AFTER_CR'
        }
        else if (ch === '\n') {
          if (this.hasDataInRow) {
            this.row.push('')
            rows.push(this.row)
            this.row = []
            this.hasDataInRow = false
          }
          else {
            rows.push([])
          }
        }
        else {
          this.field = ch
          this.hasDataInRow = true
          this.state = 'UNQUOTED'
        }
        continue
      }

      if (this.state === 'UNQUOTED') {
        if (ch === this.delimiter) {
          this.row.push(this.field)
          this.field = ''
          this.state = 'START_FIELD'
        }
        else if (ch === '\r') {
          this.row.push(this.field)
          this.field = ''
          rows.push(this.row)
          this.row = []
          this.hasDataInRow = false
          this.state = 'AFTER_CR'
        }
        else if (ch === '\n') {
          this.row.push(this.field)
          this.field = ''
          rows.push(this.row)
          this.row = []
          this.hasDataInRow = false
          this.state = 'START_FIELD'
        }
        else {
          this.field += ch
        }
        continue
      }

      if (this.state === 'QUOTED') {
        if (ch === '"') {
          this.state = 'QUOTE_IN_QUOTED'
        }
        else {
          this.field += ch
        }
        continue
      }

      // QUOTE_IN_QUOTED
      if (ch === '"') {
        this.field += '"'
        this.state = 'QUOTED'
      }
      else if (ch === this.delimiter) {
        this.row.push(this.field)
        this.field = ''
        this.state = 'START_FIELD'
      }
      else if (ch === '\r') {
        this.row.push(this.field)
        this.field = ''
        rows.push(this.row)
        this.row = []
        this.hasDataInRow = false
        this.state = 'AFTER_CR'
      }
      else if (ch === '\n') {
        this.row.push(this.field)
        this.field = ''
        rows.push(this.row)
        this.row = []
        this.hasDataInRow = false
        this.state = 'START_FIELD'
      }
      else {
        this.field += ch
        this.state = 'UNQUOTED'
      }
    }

    return rows
  }

  finish(): string[][] {
    if (this.state === 'UNQUOTED' || this.state === 'QUOTED' || this.state === 'QUOTE_IN_QUOTED' || this.hasDataInRow) {
      this.row.push(this.field)
      const finalRow = this.row
      this.field = ''
      this.row = []
      this.hasDataInRow = false
      this.state = 'START_FIELD'
      return [finalRow]
    }

    return []
  }
}

async function* iterateTextChunks(input: ImportInput): AsyncGenerator<string> {
  if (typeof input === 'string') {
    yield input
    return
  }

  const decoder = new TextDecoder('utf-8')

  if (input instanceof Uint8Array) {
    yield decoder.decode(input)
    return
  }

  if (typeof (input as ReadableStream<Uint8Array | string>).getReader === 'function') {
    const reader = (input as ReadableStream<Uint8Array | string>).getReader()

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        if (typeof value === 'string') yield value
        else if (value) yield decoder.decode(value, { stream: true })
      }

      const trailing = decoder.decode()
      if (trailing) yield trailing
    }
    finally {
      reader.releaseLock()
    }

    return
  }

  if (Symbol.asyncIterator in input && typeof (input as AsyncIterable<Uint8Array | string>)[Symbol.asyncIterator] === 'function') {
    for await (const chunk of input as AsyncIterable<Uint8Array | string>) {
      if (typeof chunk === 'string') yield chunk
      else if (chunk) yield decoder.decode(chunk, { stream: true })
    }

    const trailing = decoder.decode()
    if (trailing) yield trailing
    return
  }

  for (const chunk of input as Iterable<Uint8Array | string>) {
    if (typeof chunk === 'string') yield chunk
    else if (chunk) yield decoder.decode(chunk, { stream: true })
  }

  const trailing = decoder.decode()
  if (trailing) yield trailing
}

function normalizeValidationErrors(result: ImportValidationResult): string[] | null {
  if (result === true) return null
  if (result === false) return ['Validation failed']
  if (typeof result === 'string') return result.length > 0 ? [result] : null
  if (Array.isArray(result)) return result.length > 0 ? result.map(String) : null

  if (result && typeof result === 'object') {
    if (result.valid) return null

    const errs = result.errors
    if (!errs) return ['Validation failed']
    if (Array.isArray(errs)) return errs.length > 0 ? errs.map(String) : ['Validation failed']

    const flattened: string[] = []

    for (const [field, messages] of Object.entries(errs)) {
      if (Array.isArray(messages)) {
        for (const msg of messages) flattened.push(`${field}: ${String(msg)}`)
      }
      else {
        flattened.push(`${field}: ${String(messages)}`)
      }
    }

    return flattened.length > 0 ? flattened : ['Validation failed']
  }

  return ['Validation failed']
}

function extractSchemaErrors(errors: unknown): string[] {
  if (!errors) return ['Validation failed']

  if (Array.isArray(errors)) {
    return errors.map((e) => {
      if (typeof e === 'string') return e
      if (e && typeof e === 'object' && 'message' in e) return String((e as { message: unknown }).message)

      return String(e)
    })
  }

  if (typeof errors === 'object') {
    const out: string[] = []

    for (const [k, v] of Object.entries(errors as Record<string, unknown>)) {
      if (Array.isArray(v)) out.push(...v.map(m => `${k}: ${String(m)}`))
      else out.push(`${k}: ${String(v)}`)
    }

    return out.length > 0 ? out : ['Validation failed']
  }

  return [String(errors)]
}

async function* parseInputRecords(
  input: ImportInput,
  options: ImportRecordsOptions,
): AsyncGenerator<{ rowNumber: number, record?: Record<string, unknown>, parseError?: string, raw: Record<string, unknown> | string }> {
  const format: DataTransferFormat = options.format ?? 'csv'
  const skipEmptyLines = options.skipEmptyLines !== false

  if (format === 'ndjson') {
    let buffer = ''
    let firstChunk = true
    let rowNumber = 0

    const processLine = (line: string) => {
      const trimmed = line.trim()
      if (!trimmed && skipEmptyLines) return null

      rowNumber++

      try {
        const parsed = JSON.parse(trimmed)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { rowNumber, parseError: 'NDJSON line must be a JSON object', raw: trimmed }
        }

        return { rowNumber, record: parsed as Record<string, unknown>, raw: parsed as Record<string, unknown> }
      }
      catch (err) {
        return { rowNumber, parseError: err instanceof Error ? err.message : String(err), raw: trimmed }
      }
    }

    for await (const chunk of iterateTextChunks(input)) {
      let text = chunk

      if (firstChunk) {
        firstChunk = false
        if (text.startsWith('\uFEFF')) text = text.slice(1)
      }

      buffer += text
      let start = 0
      let nlIdx = buffer.indexOf('\n', start)

      while (nlIdx !== -1) {
        const line = buffer.slice(start, nlIdx).replace(/\r$/, '')
        start = nlIdx + 1
        const item = processLine(line)
        if (item) yield item
        nlIdx = buffer.indexOf('\n', start)
      }

      if (start > 0) {
        buffer = buffer.slice(start)
      }
    }

    if (buffer.length > 0) {
      const item = processLine(buffer.replace(/\r$/, ''))
      if (item) yield item
    }

    return
  }

  const delimiter: ',' | '\t' = format === 'tsv' ? '\t' : ','
  const hasHeader = options.hasHeader !== false
  const trimHeaders = options.trimHeaders !== false
  const parser = new IncrementalDelimitedParser(delimiter)
  let headers: string[] | null = hasHeader ? null : (options.columns ? [...options.columns] : null)
  let rowNumber = 0

  const handleParsedRows = function* (rows: string[][]) {
    for (const fields of rows) {
      const isBlank = fields.length === 0 || (fields.length === 1 && fields[0] === '')
      if (isBlank && skipEmptyLines) continue

      if (hasHeader && headers === null) {
        const parsedHeaders = trimHeaders ? fields.map(h => h.trim()) : fields
        headers = options.columns ? [...options.columns] : parsedHeaders
        continue
      }

      rowNumber++
      const cols = headers ?? fields.map((_, idx) => `col_${idx}`)
      const record: Record<string, unknown> = {}

      for (let i = 0; i < cols.length; i++) {
        Object.defineProperty(record, cols[i]!, {
          value: fields[i] ?? '',
          writable: true,
          enumerable: true,
          configurable: true,
        })
      }

      const rawCopy: Record<string, unknown> = {}

      for (const [k, v] of Object.entries(record)) {
        Object.defineProperty(rawCopy, k, {
          value: v,
          writable: true,
          enumerable: true,
          configurable: true,
        })
      }

      yield { rowNumber, record, raw: rawCopy }
    }
  }

  for await (const chunk of iterateTextChunks(input)) {
    yield* handleParsedRows(parser.push(chunk))
  }
  yield* handleParsedRows(parser.finish())
}

/**
 * Incrementally stream-parse, transform, validate, and bulk-insert/upsert records
 * from CSV, TSV, or NDJSON input with constant memory and structured error reporting.
 */
export async function importRecordsStream(
  streamOrText: ImportInput,
  options: ImportRecordsOptions = {},
): Promise<ImportResult> {
  const rawBatchSize = options.batchSize
  const batchSize = rawBatchSize !== undefined && Number.isFinite(rawBatchSize)
    ? Math.max(1, Math.floor(rawBatchSize))
    : 100
  const fallbackRowByRow = options.fallbackRowByRow !== false

  let totalRows = 0
  let imported = 0
  let skipped = 0
  let failed = 0
  const errors: ImportRowError[] = []

  type QueuedRow = { rowNumber: number, data: Record<string, unknown>, raw: Record<string, unknown> | string }
  let batch: QueuedRow[] = []

  const reportProgress = async (): Promise<void> => {
    if (!options.onProgress) return

    const total = options.totalRowsEstimate
    const percent = total && total > 0 ? Math.min(100, (totalRows / total) * 100) : undefined
    await options.onProgress({
      processed: totalRows,
      imported,
      skipped,
      failed,
      ...(total !== undefined ? { total } : {}),
      ...(percent !== undefined ? { percent } : {}),
    })
  }

  const persistBatch = async (items: QueuedRow[]): Promise<void> => {
    if (items.length === 0) return

    const payload = items.map(item => item.data)

    if (options.insertBatch) {
      try {
        const count = await options.insertBatch(payload)
        imported += typeof count === 'number' ? count : items.length
      }
      catch (err) {
        const msg = err instanceof Error ? err.message : String(err)

        for (const item of items) {
          failed++
          errors.push({ row: item.rowNumber, errors: [msg], raw: item.raw })
        }
      }

      await reportProgress()
      return
    }

    if (options.model) {
      const model = options.model

      try {
        if (options.upsertBy && typeof model.upsert === 'function') {
          await model.upsert(payload, options.upsertBy, options.updateColumns)
          imported += items.length
        }
        else if (typeof model.createMany === 'function') {
          await model.createMany(payload)
          imported += items.length
        }
        else if (typeof model.create === 'function') {
          for (const item of items) {
            try {
              await model.create(item.data)
              imported++
            }
            catch (rowErr) {
              failed++
              errors.push({
                row: item.rowNumber,
                errors: [rowErr instanceof Error ? rowErr.message : String(rowErr)],
                raw: item.raw,
              })
            }
          }
        }
        else {
          throw new TypeError('[orm/data-transfer] model target must expose upsert(), createMany(), or create()')
        }
      }
      catch (batchErr) {
        if (fallbackRowByRow && (typeof model.upsert === 'function' || typeof model.create === 'function')) {
          for (const item of items) {
            try {
              if (options.upsertBy && typeof model.upsert === 'function') {
                await model.upsert([item.data], options.upsertBy, options.updateColumns)
              }
              else if (typeof model.create === 'function') {
                await model.create(item.data)
              }
              else {
                throw batchErr
              }

              imported++
            }
            catch (rowErr) {
              failed++
              errors.push({
                row: item.rowNumber,
                errors: [rowErr instanceof Error ? rowErr.message : String(rowErr)],
                raw: item.raw,
              })
            }
          }
        }
        else {
          const msg = batchErr instanceof Error ? batchErr.message : String(batchErr)

          for (const item of items) {
            failed++
            errors.push({ row: item.rowNumber, errors: [msg], raw: item.raw })
          }
        }
      }

      await reportProgress()
      return
    }

    // Dry-run / validation-only mode (no persistence target supplied)
    imported += items.length
    await reportProgress()
  }

  for await (const item of parseInputRecords(streamOrText, options)) {
    totalRows++

    if (item.parseError || !item.record) {
      failed++
      errors.push({ row: item.rowNumber, errors: [item.parseError ?? 'Failed to parse row'], raw: item.raw })
      continue
    }

    let candidate: Record<string, unknown> | null | undefined = item.record

    if (options.transform) {
      try {
        candidate = await options.transform(item.record, item.rowNumber)
      }
      catch (err) {
        failed++
        errors.push({
          row: item.rowNumber,
          errors: [err instanceof Error ? err.message : String(err)],
          raw: item.raw,
        })
        continue
      }
    }

    if (candidate === null || candidate === undefined) {
      skipped++
      continue
    }

    const rowErrors: string[] = []

    if (options.schema) {
      try {
        const schemaResult = await options.schema.validate(candidate)

        if (!schemaResult.valid) {
          rowErrors.push(...extractSchemaErrors(schemaResult.errors))
        }
      }
      catch (err) {
        rowErrors.push(err instanceof Error ? err.message : String(err))
      }
    }

    if (options.validate) {
      try {
        const validResult = await options.validate(candidate, item.rowNumber)
        const errs = normalizeValidationErrors(validResult)
        if (errs) rowErrors.push(...errs)
      }
      catch (err) {
        rowErrors.push(err instanceof Error ? err.message : String(err))
      }
    }

    if (rowErrors.length > 0) {
      failed++
      errors.push({ row: item.rowNumber, errors: rowErrors, raw: item.raw })
      continue
    }

    batch.push({ rowNumber: item.rowNumber, data: candidate, raw: item.raw })

    if (batch.length >= batchSize) {
      const toFlush = batch
      batch = []
      await persistBatch(toFlush)
    }
  }

  if (batch.length > 0) {
    await persistBatch(batch)
  }
  else {
    await reportProgress()
  }

  return {
    totalRows,
    imported,
    skipped,
    failed,
    errors,
  }
}

/**
 * Format structured import errors as an RFC 4180 CSV report (with formula-injection
 * neutralization) suitable for returning to the user as a downloadable error log.
 */
export function formatImportErrorsCsv(errors: readonly ImportRowError[]): string {
  const lines = ['row,errors,raw']

  for (const entry of errors) {
    const rowCell = formatDelimitedCell(entry.row, ',', true)
    const errCell = formatDelimitedCell(entry.errors.join('; '), ',', true)
    const rawStr = typeof entry.raw === 'string' ? entry.raw : JSON.stringify(entry.raw)
    const rawCell = formatDelimitedCell(rawStr, ',', true)
    lines.push(`${rowCell},${errCell},${rawCell}`)
  }

  return `${lines.join('\r\n')}\r\n`
}
