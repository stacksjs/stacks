import type { CurrencyCode } from './driver/types'

export type AccessGrantingSubscriptionStatus = 'active' | 'trialing'

export interface PeriodBounds {
  start: string | null
  end: string | null
}

/** Provider subscription state determines access; successful API creation alone does not. */
export function subscriptionGrantsAccess(status: string | null | undefined): status is AccessGrantingSubscriptionStatus {
  return status === 'active' || status === 'trialing'
}

function isoFromUnix(value: unknown): string | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? new Date(value * 1000).toISOString()
    : null
}

function stripeIdOf(value: unknown): string | null {
  if (typeof value === 'string') return value || null
  if (value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string')
    return (value as { id: string }).id || null

  return null
}

/** Read both legacy subscription periods and item periods used by newer Stripe APIs. */
export function subscriptionPeriod(subscription: {
  current_period_start?: number
  current_period_end?: number
  items?: { data?: Array<{ current_period_start?: number, current_period_end?: number }> }
}): PeriodBounds {

  const item = subscription.items?.data?.[0]
  return {
    start: isoFromUnix(subscription.current_period_start ?? item?.current_period_start),
    end: isoFromUnix(subscription.current_period_end ?? item?.current_period_end),
  }
}

/**
 * Read the subscription id from a Stripe Invoice across API versions:
 * `parent.subscription_details.subscription` (2025-03-31.basil+),
 * line item `parent.subscription_item_details.subscription`, or legacy
 * top-level `subscription`.
 */
export function invoiceSubscriptionId(invoice: unknown): string | null {
  if (!invoice || typeof invoice !== 'object') return null

  const record = invoice as Record<string, unknown>
  const parent = record.parent && typeof record.parent === 'object'
    ? record.parent as Record<string, unknown>
    : null
  const subDetails = parent?.subscription_details && typeof parent.subscription_details === 'object'
    ? parent.subscription_details as Record<string, unknown>
    : null

  const fromParent = stripeIdOf(subDetails?.subscription)
  if (fromParent) return fromParent

  const fromTopLevel = stripeIdOf(record.subscription)
  if (fromTopLevel) return fromTopLevel

  const lines = record.lines && typeof record.lines === 'object'
    ? (record.lines as { data?: Array<Record<string, unknown>> }).data
    : undefined
  const firstLine = Array.isArray(lines) ? lines[0] : undefined
  const lineParent = firstLine?.parent && typeof firstLine.parent === 'object'
    ? firstLine.parent as Record<string, unknown>
    : null
  const lineSubDetails = lineParent?.subscription_item_details && typeof lineParent.subscription_item_details === 'object'
    ? lineParent.subscription_item_details as Record<string, unknown>
    : null

  return stripeIdOf(lineSubDetails?.subscription)
}

/** Read the billing period covered by a Stripe Invoice, preferring line-item periods over invoice-level bounds. */
export function invoicePeriod(invoice: unknown): PeriodBounds {
  if (!invoice || typeof invoice !== 'object') return { start: null, end: null }

  const record = invoice as Record<string, unknown>
  const lines = record.lines && typeof record.lines === 'object'
    ? (record.lines as { data?: Array<{ period?: { start?: number, end?: number } }> }).data
    : undefined
  const linePeriod = Array.isArray(lines) ? lines[0]?.period : undefined
  return {
    start: isoFromUnix(linePeriod?.start ?? record.period_start),
    end: isoFromUnix(linePeriod?.end ?? record.period_end),
  }
}

export type InvoiceOutcomeStatus = 'paid' | 'payment_failed'

export interface InvoiceOutcome {
  status: InvoiceOutcomeStatus
  invoiceId: string
  subscriptionId: string | null
  customerId: string | null
  billingReason: string | null
  amountPaid: number | null
  amountDue: number | null
  currency: CurrencyCode | null
  periodStart: string | null
  periodEnd: string | null
  attemptCount: number | null
  hostedInvoiceUrl: string | null
  invoicePdf: string | null
  invoice: Record<string, unknown>
}

/**
 * Normalize a Stripe `invoice.paid` or `invoice.payment_failed` webhook event
 * across Stripe API versions (both legacy `invoice.subscription` and basil+
 * `invoice.parent.subscription_details.subscription`), or return `null` for
 * any other event type.
 */
export function invoiceOutcome(event: { type: string, data?: { object?: unknown } } | null | undefined): InvoiceOutcome | null {
  if (!event || typeof event.type !== 'string') return null
  if (event.type !== 'invoice.paid' && event.type !== 'invoice.payment_failed') return null

  const invoice = event.data?.object
  if (!invoice || typeof invoice !== 'object') return null

  const record = invoice as Record<string, unknown>
  if (typeof record.id !== 'string' || !record.id) return null

  const period = invoicePeriod(record)
  return {
    status: event.type === 'invoice.paid' ? 'paid' : 'payment_failed',
    invoiceId: record.id,
    subscriptionId: invoiceSubscriptionId(record),
    customerId: stripeIdOf(record.customer),
    billingReason: typeof record.billing_reason === 'string' && record.billing_reason ? record.billing_reason : null,
    amountPaid: typeof record.amount_paid === 'number' && Number.isFinite(record.amount_paid) ? record.amount_paid : null,
    amountDue: typeof record.amount_due === 'number' && Number.isFinite(record.amount_due) ? record.amount_due : null,
    currency: typeof record.currency === 'string' && record.currency ? record.currency.toLowerCase() : null,
    periodStart: period.start,
    periodEnd: period.end,
    attemptCount: typeof record.attempt_count === 'number' && Number.isFinite(record.attempt_count) ? record.attempt_count : null,
    hostedInvoiceUrl: typeof record.hosted_invoice_url === 'string' && record.hosted_invoice_url ? record.hosted_invoice_url : null,
    invoicePdf: typeof record.invoice_pdf === 'string' && record.invoice_pdf ? record.invoice_pdf : null,
    invoice: record,
  }
}
