import { afterAll, describe, expect, it, mock } from 'bun:test'

/** Listing a customer's invoices for a billing page, a page at a time. */

const listed: unknown[] = []
const invoice = (id: string, fields: Record<string, unknown> = {}) => ({
  id, number: `INV-${id}`, status: 'paid', created: 1_790_000_000, period_start: 1_787_000_000, period_end: 1_790_000_000,
  currency: 'eur', subtotal: 2900, total: 2900, amount_due: 2900, amount_paid: 2900,
  hosted_invoice_url: `https://invoice.stripe.test/${id}`, invoice_pdf: `https://invoice.stripe.test/${id}.pdf`, ...fields,
})

const realStripeModule = { ...await import('../src/drivers/stripe') }
mock.module('../src/drivers/stripe', () => ({
  ...realStripeModule,
  stripe: {
    invoices: {
      list: async (params: unknown) => {
        listed.push(params)
        return { data: [invoice('in_3', { total_taxes: [{ amount: 551 }], total: 3451 }), invoice('in_2', { status: 'draft' }), invoice('in_1', { tax: 0 })], has_more: true }
      },
    },
  },
}))
afterAll(() => {
  mock.module('../src/drivers/stripe', () => realStripeModule)
})

const { listInvoices, summarizeInvoice } = await import('../src/billable/invoice')

describe('listInvoices', () => {
  it('lists a customer\'s finalized invoices with amounts, tax and links, and pages on', async () => {
    const page = await listInvoices('cus_1', { limit: 3, startingAfter: 'in_4' })
    expect(listed).toEqual([{ customer: 'cus_1', limit: 3, starting_after: 'in_4' }])
    expect(page.hasMore).toBe(true)
    expect(page.data.map(i => i.id)).toEqual(['in_3', 'in_1'])
    expect(page.data[0]).toMatchObject({ number: 'INV-in_3', status: 'paid', currency: 'eur', subtotal: 2900, tax: 551, total: 3451, invoicePdf: 'https://invoice.stripe.test/in_3.pdf' })
    expect(page.data[0]!.created.toISOString()).toBe(new Date(1_790_000_000_000).toISOString())
  })

  it('keeps the page size within what Stripe allows', async () => {
    listed.length = 0
    await listInvoices('cus_1', { limit: 1000 })
    await listInvoices('cus_1')
    expect(listed).toEqual([{ customer: 'cus_1', limit: 100 }, { customer: 'cus_1', limit: 24 }])
  })

  it('reads tax from either API shape', () => {
    expect(summarizeInvoice(invoice('a', { tax: 120 }) as never).tax).toBe(120)
    expect(summarizeInvoice(invoice('b', { total_taxes: [{ amount: 10 }, { amount: 5 }] }) as never).tax).toBe(15)
  })
})
