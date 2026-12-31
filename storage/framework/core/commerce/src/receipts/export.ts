import type { ModelRow, Receipt } from '@stacksjs/orm'
import type { SpreadsheetWrapper } from 'ts-spreadsheets'
import { writeFile } from 'node:fs/promises'
import { createSpreadsheet } from 'ts-spreadsheets'
import { fetchAll } from './fetch'

type ReceiptJsonResponse = ModelRow<typeof Receipt>

export interface ExportedReceipt {
  'Receipt ID': number
  'Printer': string
  'Document': string
  'Timestamp': string
  'Status': string
  'Size': number
  'Pages': number
  'Duration': number
}

export interface ReceiptExportSummary {
  totalReceipts: number
  successCount: number
  failedCount: number
  warningCount: number
  successRate: number
  totalSize: number
  totalPages: number
  totalDuration: number
  averageDuration: number
}

export interface ReceiptExportOptions {
  /** Provide receipts directly instead of querying the database. */
  receipts?: ReadonlyArray<ReceiptJsonResponse>
  /** Append a summary totals row to CSV / spreadsheet exports. Defaults to true. */
  includeSummary?: boolean
}

export interface ReceiptJsonExportPayload {
  exportedAt: string
  summary: ReceiptExportSummary
  receipts: ExportedReceipt[]
}

const FORMULA_TRIGGER_RE = /^[\s\t\r]*[=+\-@\t\r]/

/**
 * Neutralize spreadsheet formula injection (CSV/Excel DDE & formula cells).
 * Any string beginning with `=`, `+`, `-`, `@`, tab, or CR (even after
 * leading whitespace) is prefixed with a single quote `'`.
 */
export function sanitizeCsvCell(value: unknown): string {
  if (value === null || value === undefined)
    return ''

  const str = String(value)
  if (str.length > 0 && FORMULA_TRIGGER_RE.test(str))
    return `'${str}`

  return str
}

function escapeCsvField(value: unknown): string {
  const safe = typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : sanitizeCsvCell(value)
  if (/[",\r\n]/.test(safe))
    return `"${safe.replace(/"/g, '""')}"`

  return safe
}

function fieldValue(receipt: ReceiptJsonResponse, camel: keyof ReceiptJsonResponse, snake: string = String(camel)): unknown {
  const record = receipt as unknown as Record<string, unknown>
  return record[String(camel)] ?? record[snake]
}

function numberValue(receipt: ReceiptJsonResponse, camel: keyof ReceiptJsonResponse, snake: string = String(camel)): number {
  const raw = fieldValue(receipt, camel, snake)
  if (typeof raw === 'number')
    return Number.isFinite(raw) ? raw : 0

  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : 0
}

function stringValue(receipt: ReceiptJsonResponse, camel: keyof ReceiptJsonResponse, snake: string = String(camel)): string {
  const raw = fieldValue(receipt, camel, snake)
  return raw == null ? '' : String(raw)
}

function formatTimestamp(raw: unknown): string {
  if (raw instanceof Date)
    return Number.isNaN(raw.getTime()) ? '' : raw.toISOString()

  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw <= 2_147_483_647 ? raw * 1000 : raw
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? '' : d.toISOString()
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed)
      return ''
    if (/^\d{10}$/.test(trimmed))
      return new Date(Number(trimmed) * 1000).toISOString()

    return trimmed
  }

  return ''
}

/**
 * Compute aggregate summary totals for a set of receipts.
 */
export function calculateReceiptsSummary(receipts: ReadonlyArray<ReceiptJsonResponse>): ReceiptExportSummary {
  let successCount = 0
  let failedCount = 0
  let warningCount = 0
  let totalSize = 0
  let totalPages = 0
  let totalDuration = 0

  for (const receipt of receipts) {
    const status = stringValue(receipt, 'status').toLowerCase()
    if (status === 'success')
      successCount += 1
    else if (status === 'failed')
      failedCount += 1
    else if (status === 'warning')
      warningCount += 1

    totalSize += numberValue(receipt, 'size')
    totalPages += numberValue(receipt, 'pages')
    totalDuration += numberValue(receipt, 'duration')
  }

  const totalReceipts = receipts.length
  const successRate = totalReceipts > 0 ? Math.round((successCount / totalReceipts) * 100) : 0
  const averageDuration = totalReceipts > 0 ? Math.round((totalDuration / totalReceipts) * 100) / 100 : 0

  return {
    totalReceipts,
    successCount,
    failedCount,
    warningCount,
    successRate,
    totalSize,
    totalPages,
    totalDuration,
    averageDuration,
  }
}

function toExportedReceipt(receipt: ReceiptJsonResponse): ExportedReceipt {
  return {
    'Receipt ID': numberValue(receipt, 'id'),
    'Printer': stringValue(receipt, 'printer'),
    'Document': stringValue(receipt, 'document'),
    'Timestamp': formatTimestamp(fieldValue(receipt, 'timestamp')),
    'Status': stringValue(receipt, 'status'),
    'Size': numberValue(receipt, 'size'),
    'Pages': numberValue(receipt, 'pages'),
    'Duration': numberValue(receipt, 'duration'),
  }
}

/**
 * Prepare receipts data for spreadsheet/CSV export with formula-injection
 * neutralization and optional summary totals row.
 */
export function prepareReceiptsForExport(
  receipts: ReadonlyArray<ReceiptJsonResponse>,
  options: { includeSummary?: boolean } = {},
): { headings: (keyof ExportedReceipt)[], data: (string | number)[][], summary: ReceiptExportSummary } {
  const headings: (keyof ExportedReceipt)[] = [
    'Receipt ID',
    'Printer',
    'Document',
    'Timestamp',
    'Status',
    'Size',
    'Pages',
    'Duration',
  ]

  const summary = calculateReceiptsSummary(receipts)

  const data: (string | number)[][] = receipts.map((receipt) => {
    const row = toExportedReceipt(receipt)
    return [
      row['Receipt ID'],
      sanitizeCsvCell(row.Printer),
      sanitizeCsvCell(row.Document),
      sanitizeCsvCell(row.Timestamp),
      sanitizeCsvCell(row.Status),
      row.Size,
      row.Pages,
      row.Duration,
    ]
  })

  if (options.includeSummary !== false) {
    data.push([
      'TOTAL',
      `Receipts: ${summary.totalReceipts}`,
      `Success: ${summary.successCount} | Failed: ${summary.failedCount} | Warning: ${summary.warningCount}`,
      '',
      `${summary.successRate}%`,
      summary.totalSize,
      summary.totalPages,
      summary.totalDuration,
    ])
  }

  return { headings, data, summary }
}

/**
 * Export receipts to an RFC 4180 CSV string with formula-injection protection
 * and optional summary totals row.
 */
export async function exportReceiptsToCsv(options: ReceiptExportOptions = {}): Promise<string> {
  const receipts = options.receipts ?? await fetchAll()
  const { headings, data } = prepareReceiptsForExport(receipts, { includeSummary: options.includeSummary })

  const lines = [
    headings.map(escapeCsvField).join(','),
    ...data.map(row => row.map(escapeCsvField).join(',')),
  ]

  return lines.join('\n')
}

/**
 * Export receipts to a structured JSON string with aggregate summary totals.
 */
export async function exportReceiptsToJson(options: ReceiptExportOptions = {}): Promise<string> {
  const receipts = options.receipts ?? await fetchAll()
  const payload: ReceiptJsonExportPayload = {
    exportedAt: new Date().toISOString(),
    summary: calculateReceiptsSummary(receipts),
    receipts: receipts.map(toExportedReceipt),
  }

  return JSON.stringify(payload, null, 2)
}

/**
 * Export receipts in CSV, JSON, or Excel spreadsheet format.
 * Returns a string for `'csv'` and `'json'`, or a `SpreadsheetWrapper` for `'excel'`.
 */
export async function exportReceipts(
  format: 'csv' | 'json' | 'excel' = 'csv',
  options: ReceiptExportOptions = {},
): Promise<string | SpreadsheetWrapper> {
  if (format === 'json')
    return exportReceiptsToJson(options)

  if (format === 'csv')
    return exportReceiptsToCsv(options)

  const receipts = options.receipts ?? await fetchAll()
  const { headings, data } = prepareReceiptsForExport(receipts, { includeSummary: options.includeSummary })
  return createSpreadsheet({ headings, data }, { type: 'excel' })
}

/**
 * Export receipts and return an HTTP download Response.
 */
export async function downloadReceipts(
  format: 'csv' | 'json' | 'excel' = 'csv',
  filename?: string,
  options: ReceiptExportOptions = {},
): Promise<Response> {
  const dateTag = new Date().toISOString().split('T')[0]

  if (format === 'json') {
    const json = await exportReceiptsToJson(options)
    const name = filename || `receipts_export_${dateTag}.json`
    return new Response(json, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${name}"`,
      },
    })
  }

  if (format === 'csv') {
    const csv = await exportReceiptsToCsv(options)
    const name = filename || `receipts_export_${dateTag}.csv`
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${name}"`,
      },
    })
  }

  const spreadsheet = await exportReceipts('excel', options) as SpreadsheetWrapper
  const name = filename || `receipts_export_${dateTag}.xlsx`
  return spreadsheet.download(name)
}

/**
 * Store receipts export to disk.
 */
export async function storeReceiptsExport(
  format: 'csv' | 'json' | 'excel' = 'csv',
  path?: string,
  options: ReceiptExportOptions = {},
): Promise<void> {
  const dateTag = new Date().toISOString().split('T')[0]

  if (format === 'json') {
    const json = await exportReceiptsToJson(options)
    await writeFile(path || `receipts_export_${dateTag}.json`, json, 'utf8')
    return
  }

  if (format === 'csv') {
    const csv = await exportReceiptsToCsv(options)
    await writeFile(path || `receipts_export_${dateTag}.csv`, csv, 'utf8')
    return
  }

  const spreadsheet = await exportReceipts('excel', options) as SpreadsheetWrapper
  spreadsheet.store(path || `receipts_export_${dateTag}.xlsx`)
}
