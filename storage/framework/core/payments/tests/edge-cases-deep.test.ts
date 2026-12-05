import { describe, expect, it } from 'bun:test'
import {
  downloadInvoice,
  formatInvoiceCurrency,
  renderInvoiceHtml,
  renderInvoicePdfBuffer,
} from '../src/billable/invoice-pdf'

describe('@stacksjs/payments Invoice PDF & HTML renderer edge cases', () => {
  const vendor = {
    vendor: 'Acme & Sons <Ltd> "Corp"',
    product: 'Stacks Pro',
    street: '123 Main St',
    location: 'San Francisco, CA',
    email: 'billing@acme.test',
    vat: 'EU123456789',
  }

  it('formats zero-decimal, standard, negative, zero, and unknown currencies in HTML and ASCII modes', () => {
    expect(formatInvoiceCurrency(0, 'usd')).toBe('$0.00')
    expect(formatInvoiceCurrency(1999, 'USD')).toBe('$19.99')
    expect(formatInvoiceCurrency(-250, 'usd')).toBe('-$2.50')
    expect(formatInvoiceCurrency(1500, 'jpy')).toBe('¥1,500')
    expect(formatInvoiceCurrency(1500, 'jpy', true)).toBe('JPY 1,500')
    expect(formatInvoiceCurrency(-5000, 'krw', true)).toBe('-KRW 5,000')
    expect(formatInvoiceCurrency(12345, 'eur', false)).toBe('€123.45')
    expect(formatInvoiceCurrency(12345, 'eur', true)).toBe('EUR 123.45')
    expect(formatInvoiceCurrency(1000, 'gbp', false)).toBe('£10.00')
    expect(formatInvoiceCurrency(1000, 'gbp', true)).toBe('GBP 10.00')
    expect(formatInvoiceCurrency(4200, 'chf')).toBe('CHF 42.00')
  })

  it('handles empty line items, zero-quantity items, discounts, unix seconds vs ms timestamps, and invalid dates', () => {
    const htmlSec = renderInvoiceHtml({
      id: 'inv_1',
      number: 'INV-001',
      date: 1700000000, // unix seconds (< 1e11)
      dueDate: 1700000000000, // unix ms (>= 1e11)
      currency: 'usd',
      items: [],
      discount: 0,
      tax: 0,
    }, vendor)

    expect(htmlSec).toContain('2023-11-14')
    expect(htmlSec).toContain('Acme &amp; Sons &lt;Ltd&gt; &quot;Corp&quot;')

    const htmlInvalidDate = renderInvoiceHtml({
      id: 'inv_2',
      date: 'not-a-date',
      currency: 'usd',
      customer: { name: '<script>xss</script>', email: 'buyer@test.dev', address: '1 Ave', taxId: 'TX-1' },
      items: [
        { description: 'Zero qty credit', quantity: 0, amount: 500 },
        { description: 'Long item '.repeat(20), quantity: 2, amount: 3000 },
      ],
      discount: 500,
      tax: 250,
      taxLabel: 'VAT (10%)',
      notes: 'Thank you & stay <safe>',
    }, vendor)

    expect(htmlInvalidDate).toContain('not-a-date')
    expect(htmlInvalidDate).not.toContain('<script>xss</script>')
    expect(htmlInvalidDate).toContain('&lt;script&gt;xss&lt;/script&gt;')
    expect(htmlInvalidDate).toContain('VAT (10%)')
  })

  it('generates valid PDF 1.4 header/EOF/xref even with many items and special PDF characters (parentheses/backslashes)', () => {
    const manyItems = Array.from({ length: 40 }, (_, i) => ({
      description: `Line item (${i + 1}) \\ special chars — café`,
      quantity: 1,
      amount: 100 * (i + 1),
    }))
    const pdf = renderInvoicePdfBuffer({
      id: 'inv_many',
      number: 'INV-(2026)/01',
      date: new Date('2026-06-15T00:00:00Z'),
      status: 'paid',
      currency: 'eur',
      customer: { name: 'Jane (O\'Brien) \\ Co', email: 'jane@test.dev' },
      items: manyItems,
      discount: 500,
      tax: 300,
      notes: 'Note with (parens) and \\backslash',
    }, vendor)

    expect(pdf).toBeInstanceOf(Uint8Array)
    const text = new TextDecoder('latin1').decode(pdf)
    expect(text.startsWith('%PDF-1.4\n')).toBe(true)
    expect(text).toContain('xref')
    expect(text).toContain('startxref')
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true)
  })

  it('sanitizes dangerous filenames in downloadInvoice Content-Disposition header', async () => {
    const res = downloadInvoice({
      id: 'inv_3',
      number: '../../evil"\r\nX-Injected: 1',
      date: '2026-01-01',
      currency: 'usd',
      items: [{ description: 'Item', amount: 1000 }],
    }, vendor)

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/pdf')
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    const disposition = res.headers.get('content-disposition') ?? ''
    expect(disposition).not.toContain('\r')
    expect(disposition).not.toContain('\n')
    expect(disposition).not.toContain('/')
    expect(disposition).toMatch(/^attachment; filename="[a-zA-Z0-9._-]+"$/)

    const bytes = new Uint8Array(await res.arrayBuffer())
    expect(bytes.byteLength).toBe(Number(res.headers.get('content-length')))
    expect(new TextDecoder('latin1').decode(bytes.slice(0, 8))).toBe('%PDF-1.4')
  })
})
