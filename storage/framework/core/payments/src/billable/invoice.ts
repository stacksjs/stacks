
import type { UserModel } from '@stacksjs/orm'
import type Stripe from 'stripe'
import { stripe } from '../drivers/stripe'
import { manageCustomer } from './customer'

export interface ManageInvoice {
  list: (user: UserModel) => Promise<Stripe.Response<Stripe.ApiList<Stripe.Invoice>>>
}

/**
 * Invoices are listed with their payments expanded. This expanded
 * `data.payment_intent.payment_method`, but Stripe removed `payment_intent`
 * from the Invoice in API 2025-03-31.basil; an invoice can be paid by several
 * payments now, listed in `payments`. Expanding the old path failed the list.
 */
export const INVOICE_LIST_EXPAND = ['data.payments'] as const

export const manageInvoice: ManageInvoice = (() => {
  async function list(user: UserModel): Promise<Stripe.Response<Stripe.ApiList<Stripe.Invoice>>> {
    if (!manageCustomer.hasStripeId(user)) {
      throw new Error('Customer does not exist in Stripe')
    }

    if (!user.stripe_id) {
      throw new Error('User has no Stripe ID')
    }

    const invoices = await stripe.invoices.list({
      customer: user.stripe_id,
      expand: [...INVOICE_LIST_EXPAND],
    })

    return invoices
  }

  return { list }
})()

/** An invoice as an account's billing page shows it. Amounts in the currency's minor unit. */
export interface InvoiceSummary {
  id: string
  number: string | null
  status: string | null
  created: Date
  periodStart: Date | null
  periodEnd: Date | null
  currency: string
  subtotal: number
  /** Tax on the invoice (Stripe Tax, or 0 under reverse charge). */
  tax: number
  total: number
  amountDue: number
  amountPaid: number
  /** Stripe's page for the invoice, where it can be paid and downloaded. */
  hostedInvoiceUrl: string | null
  invoicePdf: string | null
}

const fromSeconds = (seconds: number | null | undefined): Date | null => typeof seconds === 'number' ? new Date(seconds * 1000) : null

/** An invoice summarised, on API versions before and after taxes moved to `total_taxes` (2025-03-31). */
export function summarizeInvoice(invoice: Stripe.Invoice): InvoiceSummary {
  const shaped = invoice as Stripe.Invoice & { tax?: number | null, total_taxes?: Array<{ amount: number }> | null }
  const tax = Array.isArray(shaped.total_taxes) ? shaped.total_taxes.reduce((sum, t) => sum + Number(t.amount ?? 0), 0) : Number(shaped.tax ?? 0)
  return {
    id: invoice.id ?? '',
    number: invoice.number ?? null,
    status: invoice.status ?? null,
    created: new Date(invoice.created * 1000),
    periodStart: fromSeconds(invoice.period_start),
    periodEnd: fromSeconds(invoice.period_end),
    currency: invoice.currency,
    subtotal: Number(invoice.subtotal ?? 0),
    tax,
    total: Number(invoice.total ?? 0),
    amountDue: Number(invoice.amount_due ?? 0),
    amountPaid: Number(invoice.amount_paid ?? 0),
    hostedInvoiceUrl: invoice.hosted_invoice_url ?? null,
    invoicePdf: invoice.invoice_pdf ?? null,
  }
}

/**
 * A Stripe customer's invoices, newest first, a page at a time: pass the last
 * id as `startingAfter` for the next page. Drafts are left out; they are not
 * the customer's to see until finalized.
 */
export async function listInvoices(customer: string, options: { limit?: number, startingAfter?: string, subscription?: string } = {}): Promise<{ data: InvoiceSummary[], hasMore: boolean }> {
  const limit = Math.min(Math.max(Math.floor(options.limit ?? 24), 1), 100)
  const page = await stripe.invoices.list({
    customer,
    limit,
    ...(options.startingAfter ? { starting_after: options.startingAfter } : {}),
    ...(options.subscription ? { subscription: options.subscription } : {}),
  })
  return { data: page.data.filter(invoice => invoice.status !== 'draft').map(summarizeInvoice), hasMore: page.has_more }
}
