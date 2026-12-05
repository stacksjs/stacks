/**
 * Self-contained local HTML & PDF 1.4 invoice renderer.
 *
 * Generates both printable HTML and a valid, spec-compliant PDF 1.4 binary
 * (`Uint8Array`) with zero external native dependencies, plus a ready-to-return
 * Web `Response` for `downloadInvoice()`.
 */

export interface InvoiceLineItem {
  description: string
  quantity?: number
  /** Unit price in minor units (e.g. cents). */
  unitAmount?: number
  /** Total line amount in minor units (e.g. cents). */
  amount: number
}

export interface InvoiceCustomerDetails {
  name?: string | null
  email?: string | null
  address?: string | null
  taxId?: string | null
}

export interface RenderableInvoice {
  id: string
  number?: string | null
  date: Date | string | number
  dueDate?: Date | string | number | null
  status?: string | null
  /** ISO 4217 currency code (e.g. `'usd'`, `'eur'`, `'jpy'`). */
  currency: string
  customer?: InvoiceCustomerDetails
  items: InvoiceLineItem[]
  /** Optional explicit subtotal in minor units; computed from items if omitted. */
  subtotal?: number
  /** Tax amount in minor units (defaults to 0). */
  tax?: number
  /** Optional tax display label (defaults to `'Tax'`). */
  taxLabel?: string
  /** Discount amount in minor units (positive value subtracted from total). */
  discount?: number
  /** Optional explicit total in minor units; computed as subtotal - discount + tax if omitted. */
  total?: number
  /** Optional notes displayed below totals. */
  notes?: string
}

export interface InvoiceVendorDetails {
  vendor: string
  product?: string
  street?: string
  location?: string
  phone?: string
  email?: string
  url?: string
  vat?: string
  footer?: string
}

const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'MGA',
  'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
])

const THREE_DECIMAL_CURRENCIES = new Set([
  'BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND',
])

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$',
  EUR: 'EUR ',
  GBP: 'GBP ',
  CAD: 'CA$',
  AUD: 'A$',
  JPY: 'JPY ',
}

const HTML_CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$',
  EUR: '€',
  GBP: '£',
  CAD: 'CA$',
  AUD: 'A$',
  JPY: '¥',
}

function normalizeDate(value: Date | string | number): Date {
  if (value instanceof Date) return value
  if (typeof value === 'number') {
    return new Date(Math.abs(value) < 1e11 ? value * 1000 : value)
  }
  return new Date(value)
}

function formatDateIso(value: Date | string | number): string {
  const d = normalizeDate(value)
  if (Number.isNaN(d.getTime())) return String(value)
  return d.toISOString().slice(0, 10)
}

/**
 * Format an integer minor-unit amount for display.
 * Uses ASCII-safe currency prefixes when `asciiOnly` is true (for PDF Type1 Helvetica).
 */
export function formatInvoiceCurrency(
  minorUnits: number,
  currency: string,
  asciiOnly = false,
): string {
  const safeUnits = Number.isFinite(minorUnits) ? minorUnits : 0
  const code = currency.toUpperCase()
  const negative = safeUnits < 0
  const abs = Math.abs(safeUnits)
  const isZeroDec = ZERO_DECIMAL_CURRENCIES.has(code)
  const isThreeDec = THREE_DECIMAL_CURRENCIES.has(code)
  const formattedNumber = isZeroDec
    ? Math.round(abs).toLocaleString('en-US')
    : isThreeDec
      ? (abs / 1000).toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 })
      : (abs / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  const symbolMap = asciiOnly ? CURRENCY_SYMBOLS : HTML_CURRENCY_SYMBOLS
  const prefix = symbolMap[code] ?? `${code} `
  return `${negative ? '-' : ''}${prefix}${formattedNumber}`
}

function computeTotals(invoice: RenderableInvoice): {
  subtotal: number
  discount: number
  tax: number
  total: number
} {
  const computedSubtotal = invoice.items.reduce((sum, item) => sum + item.amount, 0)
  const subtotal = invoice.subtotal ?? computedSubtotal
  const discount = invoice.discount ?? 0
  const tax = invoice.tax ?? 0
  const total = invoice.total ?? (subtotal - discount + tax)
  return { subtotal, discount, tax, total }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Render an invoice to a clean, printable, self-contained HTML5 document.
 */
export function renderInvoiceHtml(
  invoice: RenderableInvoice,
  vendorDetails: InvoiceVendorDetails,
): string {
  const invoiceNo = invoice.number || invoice.id
  const invoiceDate = formatDateIso(invoice.date)
  const dueDate = invoice.dueDate ? formatDateIso(invoice.dueDate) : null
  const { subtotal, discount, tax, total } = computeTotals(invoice)
  const fmt = (amount: number) => formatInvoiceCurrency(amount, invoice.currency, false)

  const vendorMeta = [
    vendorDetails.product,
    vendorDetails.street,
    vendorDetails.location,
    vendorDetails.phone,
    vendorDetails.email,
    vendorDetails.url,
    vendorDetails.vat ? `VAT: ${vendorDetails.vat}` : undefined,
  ].filter((v): v is string => Boolean(v))

  const customerMeta = [
    invoice.customer?.name,
    invoice.customer?.email,
    invoice.customer?.address,
    invoice.customer?.taxId ? `Tax ID: ${invoice.customer.taxId}` : undefined,
  ].filter((v): v is string => Boolean(v))

  const rowsHtml = invoice.items.map((item) => {
    const qty = item.quantity ?? 1
    const unit = item.unitAmount ?? (qty > 0 ? Math.round(item.amount / qty) : item.amount)
    return `<tr>
      <td style="padding:10px 8px;border-bottom:1px solid #e5e7eb;">${escapeHtml(item.description)}</td>
      <td style="padding:10px 8px;border-bottom:1px solid #e5e7eb;text-align:right;">${qty}</td>
      <td style="padding:10px 8px;border-bottom:1px solid #e5e7eb;text-align:right;">${escapeHtml(fmt(unit))}</td>
      <td style="padding:10px 8px;border-bottom:1px solid #e5e7eb;text-align:right;font-weight:500;">${escapeHtml(fmt(item.amount))}</td>
    </tr>`
  }).join('\n')

  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8" />',
    `<title>Invoice ${escapeHtml(invoiceNo)} - ${escapeHtml(vendorDetails.vendor)}</title>`,
    '<style>',
    'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#111827;margin:0;padding:32px;background:#ffffff;}',
    '.container{max-width:760px;margin:0 auto;}',
    '.header{display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:32px;border-bottom:2px solid #111827;padding-bottom:20px;}',
    '.muted{color:#6b7280;font-size:13px;line-height:1.5;}',
    '.badge{display:inline-block;padding:2px 8px;border-radius:4px;background:#f3f4f6;font-size:12px;text-transform:uppercase;font-weight:600;}',
    'table{width:100%;border-collapse:collapse;margin:24px 0;}',
    'th{text-align:left;padding:10px 8px;background:#f9fafb;border-bottom:2px solid #e5e7eb;font-size:13px;color:#374151;}',
    '.totals{width:280px;margin-left:auto;}',
    '.totals td{padding:6px 8px;font-size:14px;}',
    '.totals .grand td{border-top:2px solid #111827;font-weight:700;font-size:16px;padding-top:10px;}',
    '</style>',
    '</head>',
    '<body>',
    '<div class="container">',
    '  <div class="header">',
    '    <div>',
    `      <h1 style="margin:0 0 6px 0;font-size:24px;">${escapeHtml(vendorDetails.vendor)}</h1>`,
    `      <div class="muted">${vendorMeta.map(escapeHtml).join('<br />')}</div>`,
    '    </div>',
    '    <div style="text-align:right;">',
    '      <div style="font-size:22px;font-weight:700;letter-spacing:0.04em;">INVOICE</div>',
    `      <div class="muted">#${escapeHtml(invoiceNo)}</div>`,
    `      <div class="muted">Date: ${escapeHtml(invoiceDate)}</div>`,
    dueDate ? `      <div class="muted">Due: ${escapeHtml(dueDate)}</div>` : '',
    invoice.status ? `      <div style="margin-top:6px;"><span class="badge">${escapeHtml(invoice.status)}</span></div>` : '',
    '    </div>',
    '  </div>',
    customerMeta.length > 0
      ? `  <div style="margin-bottom:24px;"><div style="font-size:12px;text-transform:uppercase;color:#6b7280;font-weight:600;margin-bottom:4px;">Bill To</div><div style="font-size:14px;line-height:1.5;">${customerMeta.map(escapeHtml).join('<br />')}</div></div>`
      : '',
    '  <table>',
    '    <thead><tr><th>Description</th><th style="text-align:right;">Qty</th><th style="text-align:right;">Unit Price</th><th style="text-align:right;">Amount</th></tr></thead>',
    `    <tbody>${rowsHtml}</tbody>`,
    '  </table>',
    '  <table class="totals">',
    `    <tr><td class="muted">Subtotal</td><td style="text-align:right;">${escapeHtml(fmt(subtotal))}</td></tr>`,
    discount > 0 ? `    <tr><td class="muted">Discount</td><td style="text-align:right;">-${escapeHtml(fmt(discount))}</td></tr>` : '',
    `    <tr><td class="muted">${escapeHtml(invoice.taxLabel || 'Tax')}</td><td style="text-align:right;">${escapeHtml(fmt(tax))}</td></tr>`,
    `    <tr class="grand"><td>Total</td><td style="text-align:right;">${escapeHtml(fmt(total))}</td></tr>`,
    '  </table>',
    invoice.notes ? `  <div class="muted" style="margin-top:24px;"><strong>Notes:</strong> ${escapeHtml(invoice.notes)}</div>` : '',
    vendorDetails.footer ? `  <div class="muted" style="margin-top:32px;border-top:1px solid #e5e7eb;padding-top:12px;text-align:center;">${escapeHtml(vendorDetails.footer)}</div>` : '',
    '</div>',
    '</body>',
    '</html>',
  ].filter(Boolean).join('\n')
}

// =============================================================================
// Pure TypeScript PDF 1.4 Generator (Zero External Dependencies)
// =============================================================================

function pdfEscapeText(input: string): string {
  // Replace non-printable / non-ASCII glyphs with safe ASCII equivalents for Type1 Helvetica
  const ascii = input
    .replace(/[\u2018\u2019]/g, '\'')
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u20AC/g, 'EUR ')
    .replace(/\u00A3/g, 'GBP ')
    .replace(/\u00A5/g, 'JPY ')
    // eslint-disable-next-line no-control-regex
    .replace(/[^\x20-\x7E]/g, '?')
  return ascii
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 3))}...`
}

class SimplePdfPage {
  private commands: string[] = []

  text(x: number, y: number, content: string, options: { font?: 'F1' | 'F2', size?: number, gray?: number } = {}): void {
    const font = options.font ?? 'F1'
    const size = options.size ?? 10
    const gray = options.gray ?? 0
    this.commands.push(
      `BT ${gray.toFixed(2)} g /${font} ${size} Tf ${x.toFixed(1)} ${y.toFixed(1)} Td (${pdfEscapeText(content)}) Tj ET`,
    )
  }

  rightText(rightX: number, y: number, content: string, options: { font?: 'F1' | 'F2', size?: number, gray?: number } = {}): void {
    const size = options.size ?? 10
    // Average character width for Helvetica is ~0.52 * fontSize
    const approxWidth = content.length * size * 0.52
    this.text(Math.max(40, rightX - approxWidth), y, content, options)
  }

  line(x1: number, y1: number, x2: number, y2: number, width = 0.75, gray = 0.8): void {
    this.commands.push(
      `q ${width.toFixed(2)} w ${gray.toFixed(2)} G ${x1.toFixed(1)} ${y1.toFixed(1)} m ${x2.toFixed(1)} ${y2.toFixed(1)} l S Q`,
    )
  }

  fillRect(x: number, y: number, width: number, height: number, gray = 0.95): void {
    this.commands.push(
      `q ${gray.toFixed(2)} g ${x.toFixed(1)} ${y.toFixed(1)} ${width.toFixed(1)} ${height.toFixed(1)} re f Q`,
    )
  }

  buildStream(): string {
    return this.commands.join('\n')
  }
}

/**
 * Assemble a valid PDF 1.4 binary document with accurate byte offsets and xref table.
 */
function buildPdf14Document(contentStream: string): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder()
  const streamBytes = encoder.encode(contentStream)

  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n',
    `6 0 obj\n<< /Length ${streamBytes.byteLength} >>\nstream\n${contentStream}\nendstream\nendobj\n`,
  ]

  const chunks: Uint8Array[] = []
  const offsets: number[] = [0]
  let cursor = 0

  const pushStr = (s: string) => {
    const bytes = encoder.encode(s)
    chunks.push(bytes)
    cursor += bytes.byteLength
  }

  pushStr('%PDF-1.4\n')

  for (const obj of objects) {
    offsets.push(cursor)
    pushStr(obj)
  }

  const xrefOffset = cursor
  const xrefLines = [
    `xref`,
    `0 ${objects.length + 1}`,
    `0000000000 65535 f `,
  ]
  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n `)
  }
  pushStr(`${xrefLines.join('\n')}\n`)
  pushStr(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`)

  const totalLength = chunks.reduce((sum, c) => sum + c.byteLength, 0)
  const out = new Uint8Array(totalLength)
  let pos = 0
  for (const chunk of chunks) {
    out.set(chunk, pos)
    pos += chunk.byteLength
  }
  return out
}

/**
 * Render an invoice into a real, self-contained PDF 1.4 binary buffer (`Uint8Array`).
 */
export function renderInvoicePdfBuffer(
  invoice: RenderableInvoice,
  vendorDetails: InvoiceVendorDetails,
): Uint8Array<ArrayBuffer> {
  const page = new SimplePdfPage()
  const invoiceNo = invoice.number || invoice.id
  const invoiceDate = formatDateIso(invoice.date)
  const dueDate = invoice.dueDate ? formatDateIso(invoice.dueDate) : null
  const { subtotal, discount, tax, total } = computeTotals(invoice)
  const fmt = (amount: number) => formatInvoiceCurrency(amount, invoice.currency, true)

  const left = 50
  const right = 562
  let y = 740

  // Header left: vendor info
  page.text(left, y, vendorDetails.vendor, { font: 'F2', size: 18 })
  // Header right: INVOICE title & metadata
  page.rightText(right, y, 'INVOICE', { font: 'F2', size: 18 })

  let leftY = y - 18
  const vendorLines = [
    vendorDetails.product,
    vendorDetails.street,
    vendorDetails.location,
    vendorDetails.phone,
    vendorDetails.email,
    vendorDetails.url,
    vendorDetails.vat ? `VAT: ${vendorDetails.vat}` : undefined,
  ].filter((v): v is string => Boolean(v))

  for (const line of vendorLines) {
    page.text(left, leftY, truncateText(line, 50), { size: 9, gray: 0.35 })
    leftY -= 13
  }

  let rightY = y - 18
  page.rightText(right, rightY, `Invoice #: ${invoiceNo}`, { font: 'F2', size: 10 })
  rightY -= 14
  page.rightText(right, rightY, `Date: ${invoiceDate}`, { size: 9, gray: 0.35 })
  rightY -= 13
  if (dueDate) {
    page.rightText(right, rightY, `Due Date: ${dueDate}`, { size: 9, gray: 0.35 })
    rightY -= 13
  }
  if (invoice.status) {
    page.rightText(right, rightY, `Status: ${invoice.status.toUpperCase()}`, { font: 'F2', size: 9, gray: 0.25 })
    rightY -= 13
  }

  y = Math.min(leftY, rightY) - 10
  page.line(left, y, right, y, 1.5, 0.15)
  y -= 24

  // Bill To block
  if (invoice.customer && (invoice.customer.name || invoice.customer.email || invoice.customer.address)) {
    page.text(left, y, 'BILL TO', { font: 'F2', size: 9, gray: 0.45 })
    y -= 14
    if (invoice.customer.name) {
      page.text(left, y, invoice.customer.name, { font: 'F2', size: 11 })
      y -= 14
    }
    if (invoice.customer.email) {
      page.text(left, y, invoice.customer.email, { size: 9, gray: 0.35 })
      y -= 13
    }
    if (invoice.customer.address) {
      page.text(left, y, truncateText(invoice.customer.address, 70), { size: 9, gray: 0.35 })
      y -= 13
    }
    if (invoice.customer.taxId) {
      page.text(left, y, `Tax ID: ${invoice.customer.taxId}`, { size: 9, gray: 0.35 })
      y -= 13
    }
    y -= 12
  }

  // Table header bar
  page.fillRect(left, y - 6, right - left, 22, 0.94)
  page.text(left + 6, y + 1, 'DESCRIPTION', { font: 'F2', size: 9, gray: 0.25 })
  page.rightText(370, y + 1, 'QTY', { font: 'F2', size: 9, gray: 0.25 })
  page.rightText(465, y + 1, 'UNIT PRICE', { font: 'F2', size: 9, gray: 0.25 })
  page.rightText(right - 6, y + 1, 'AMOUNT', { font: 'F2', size: 9, gray: 0.25 })
  y -= 24

  // Line items
  for (const item of invoice.items) {
    if (y < 140) break // Prevent overflow below page margin
    const qty = item.quantity ?? 1
    const unit = item.unitAmount ?? (qty > 0 ? Math.round(item.amount / qty) : item.amount)
    page.text(left + 6, y, truncateText(item.description, 48), { size: 10 })
    page.rightText(370, y, String(qty), { size: 10 })
    page.rightText(465, y, fmt(unit), { size: 10 })
    page.rightText(right - 6, y, fmt(item.amount), { font: 'F2', size: 10 })
    y -= 8
    page.line(left, y, right, y, 0.5, 0.88)
    y -= 16
  }

  // Totals block
  y -= 8
  const labelX = 380
  page.text(labelX, y, 'Subtotal', { size: 10, gray: 0.35 })
  page.rightText(right - 6, y, fmt(subtotal), { size: 10 })
  y -= 16

  if (discount > 0) {
    page.text(labelX, y, 'Discount', { size: 10, gray: 0.35 })
    page.rightText(right - 6, y, `-${fmt(discount)}`, { size: 10 })
    y -= 16
  }

  page.text(labelX, y, invoice.taxLabel || 'Tax', { size: 10, gray: 0.35 })
  page.rightText(right - 6, y, fmt(tax), { size: 10 })
  y -= 10
  page.line(labelX, y, right, y, 1.2, 0.2)
  y -= 18

  page.text(labelX, y, 'Total', { font: 'F2', size: 12 })
  page.rightText(right - 6, y, fmt(total), { font: 'F2', size: 12 })

  if (invoice.notes) {
    y -= 32
    page.text(left, y, `Notes: ${truncateText(invoice.notes, 85)}`, { size: 9, gray: 0.35 })
  }

  const footerText = vendorDetails.footer || `Thank you for your business - ${vendorDetails.vendor}`
  page.line(left, 64, right, 64, 0.5, 0.85)
  page.text(left, 48, truncateText(footerText, 90), { size: 8, gray: 0.45 })

  return buildPdf14Document(page.buildStream())
}

/**
 * Generate a downloadable HTTP `Response` containing the rendered PDF 1.4
 * binary invoice with `Content-Type: application/pdf` and
 * `Content-Disposition: attachment`.
 */
export function downloadInvoice(
  invoice: RenderableInvoice,
  vendorDetails: InvoiceVendorDetails,
  options: { filename?: string } = {},
): Response {
  const pdfBytes = renderInvoicePdfBuffer(invoice, vendorDetails)
  const rawName = options.filename || `invoice-${invoice.number || invoice.id}.pdf`
  const safeFilename = rawName.replace(/[^a-zA-Z0-9._-]/g, '_')

  return new Response(pdfBytes as BodyInit, {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${safeFilename}"`,
      'Content-Length': String(pdfBytes.byteLength),
      'Cache-Control': 'private, no-store',
    },
  })
}
