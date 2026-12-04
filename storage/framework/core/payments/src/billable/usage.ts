import type Stripe from 'stripe'
import { db } from '@stacksjs/database/runtime'
import { assertStripeDriver } from '../driver'
import { stripe } from '@stacksjs/payments'
import { stacksIdempotencyKey } from '../idempotency'

/**
 * Usage-based billing on Stripe (stacksjs/stacks#3560): billing meters, meter
 * events, and an overage reporter that is safe to re-run.
 *
 * The flow: a plan in `config/saas.ts` has a metered price (`pricing` entry
 * with `meter`), `buddy stripe:setup` creates the meter and the price, a
 * subscription includes the price, and usage is reported as meter events -
 * which Stripe totals onto the subscription's next invoice.
 *
 * Only the Stripe driver bills on usage; any other driver refuses with a
 * `PaymentUnsupportedError` naming it.
 */

export type MeterAggregation = 'sum' | 'count' | 'last'

export interface BillingMeterOptions {
  /** The event name meter events are sent under, e.g. `api_requests`. */
  eventName: string
  /** Shown in the Stripe dashboard. Defaults to the event name. */
  displayName?: string
  /** How events in a period combine. @default 'sum' */
  aggregation?: MeterAggregation
}

/** The account's billing meters. */
export async function listBillingMeters(): Promise<Stripe.Billing.Meter[]> {
  assertStripeDriver('billing meters')
  const meters: Stripe.Billing.Meter[] = []
  for await (const meter of stripe.billing.meters.list({ limit: 100 }))
    meters.push(meter)
  return meters
}

/** The active billing meter for an event name, created when there is none. Safe to re-run. */
export async function ensureBillingMeter(options: BillingMeterOptions): Promise<Stripe.Billing.Meter> {
  assertStripeDriver('billing meters')
  const existing = (await listBillingMeters()).find(meter => meter.event_name === options.eventName && meter.status === 'active')
  if (existing)
    return existing
  return await stripe.billing.meters.create({
    display_name: options.displayName ?? options.eventName,
    event_name: options.eventName,
    default_aggregation: { formula: options.aggregation ?? 'sum' },
    customer_mapping: { type: 'by_id', event_payload_key: 'stripe_customer_id' },
    value_settings: { event_payload_key: 'value' },
  }, { idempotencyKey: stacksIdempotencyKey('billing.meter.create', options.eventName) })
}

/** Who usage is billed to: a Stripe customer id, or a billable with one. */
export type UsageCustomer = string | { stripe_id?: string | null }

function customerId(customer: UsageCustomer): string {
  const id = typeof customer === 'string' ? customer : customer.stripe_id
  if (!id)
    throw new Error('[payments] Usage can only be reported for a billable with a Stripe customer (stripe_id).')
  return id
}

export interface ReportUsageOptions {
  /** When the usage happened. @default now */
  timestamp?: Date
  /**
   * Makes a re-sent report a no-op: Stripe accepts one meter event per
   * identifier. Defaults to a key from the customer, meter, quantity and
   * timestamp, so the same report sent twice is billed once.
   */
  idempotencyKey?: string
}

/**
 * Report `quantity` units of `meter` (its event name) for a customer. Meter
 * events are totalled by Stripe onto the customer's next invoice for the
 * subscription carrying the metered price.
 */
export async function reportUsage(customer: UsageCustomer, meter: string, quantity: number, options: ReportUsageOptions = {}): Promise<Stripe.Billing.MeterEvent> {
  assertStripeDriver('usage-based billing')
  if (!Number.isFinite(quantity) || quantity < 0)
    throw new RangeError(`[payments] Usage must be a non-negative number, got ${String(quantity)}.`)
  const id = customerId(customer)
  const timestamp = options.timestamp ?? new Date()
  const identifier = options.idempotencyKey ?? stacksIdempotencyKey('usage', id, meter, quantity, timestamp.getTime())
  return await stripe.billing.meterEvents.create({
    event_name: meter,
    payload: { stripe_customer_id: id, value: String(Math.floor(quantity)) },
    timestamp: Math.floor(timestamp.getTime() / 1000),
    identifier,
  }, { idempotencyKey: identifier })
}

/* -------------------------------------------------------------------------- */
/* Overage reporting                                                           */
/* -------------------------------------------------------------------------- */

/** Which period slices have been reported. Stripe forgets identifiers after a day; this does not. */
export interface UsageReportLedger {
  has: (id: string) => Promise<boolean>
  add: (id: string, quantity: number) => Promise<void>
}

/** A ledger in memory, for tests. */
export function memoryUsageReportLedger(): UsageReportLedger & { entries: () => Array<[string, number]> } {
  const entries = new Map<string, number>()
  return {
    async has(id) { return entries.has(id) },
    async add(id, quantity) { entries.set(id, quantity) },
    entries: () => [...entries],
  }
}

const LEDGER_TABLE = 'payment_usage_reports'

/** A ledger in the app's database (`payment_usage_reports`, created on first use). */
export function databaseUsageReportLedger(): UsageReportLedger {
  let ready: Promise<void> | undefined
  const ensure = () => ready ??= (async () => {
    await db.unsafe(`CREATE TABLE IF NOT EXISTS ${LEDGER_TABLE} (id VARCHAR(255) PRIMARY KEY, quantity BIGINT NOT NULL, reported_at VARCHAR(32) NOT NULL)`).execute()
  })()
  return {
    async has(id) {
      await ensure()
      return Boolean(await (db as any).selectFrom(LEDGER_TABLE).where('id', '=', id).select(['id']).executeTakeFirst())
    },
    async add(id, quantity) {
      await ensure()
      // Two runs that reported the same slice concurrently both record it; the
      // meter event's identifier already made the second report a no-op.
      try {
        await (db as any).insertInto(LEDGER_TABLE).values({ id, quantity, reported_at: new Date().toISOString() }).execute()
      }
      catch (error) {
        if (!(await (db as any).selectFrom(LEDGER_TABLE).where('id', '=', id).select(['id']).executeTakeFirst()))
          throw error
      }
    },
  }
}

export interface OverageSlice {
  customer: UsageCustomer
  /** The Stripe meter event name the overage price is attached to. */
  meter: string
  /** The plan's allowance for the period, or null for unlimited (nothing to bill). */
  limit: number | null
  /** Units used in the period up to the start of this slice. */
  usedBefore: number
  /** Units used in the period up to the end of this slice. */
  usedThrough: number
  /** A stable name for the slice, e.g. `2026-12-01` for a day, or `acct:2026-12@15:day-3`. */
  slice: string
  /** When the slice ended: the meter event's timestamp. */
  sliceEnd: Date
}

/** Units past the limit that accrued within a slice. */
export function overageWithin(limit: number | null, usedBefore: number, usedThrough: number): number {
  if (limit === null)
    return 0
  return Math.max(0, usedThrough - limit) - Math.max(0, usedBefore - limit)
}

/** Sends a meter event: `reportUsage`, unless a caller supplies its own (a test double, another account). */
export type UsageReporter = (customer: UsageCustomer, meter: string, quantity: number, options: ReportUsageOptions) => Promise<unknown>

export interface ReportOverageSliceOptions {
  /** @default reportUsage */
  report?: UsageReporter
}

/**
 * Report one slice of a period's overage, once. The template for a scheduled
 * job: for each customer, read the period's usage at the start and the end of
 * the slice from the HQ meter (daily counters: `dailyTotals`), and call this.
 * A slice already in the ledger is skipped, so the job can run as often as it
 * likes; the meter event's identifier is the slice too, so a crash between the
 * report and the ledger write is not billed twice either.
 */
export async function reportOverageSlice(slice: OverageSlice, ledger: UsageReportLedger = databaseUsageReportLedger(), options: ReportOverageSliceOptions = {}): Promise<{ reported: number, skipped: boolean }> {
  const id = stacksIdempotencyKey('overage', customerId(slice.customer), slice.meter, slice.slice)
  if (await ledger.has(id))
    return { reported: 0, skipped: true }
  const quantity = overageWithin(slice.limit, slice.usedBefore, slice.usedThrough)
  if (quantity > 0)
    await (options.report ?? reportUsage)(slice.customer, slice.meter, quantity, { timestamp: slice.sliceEnd, idempotencyKey: id })
  await ledger.add(id, quantity)
  return { reported: quantity, skipped: false }
}

/* -------------------------------------------------------------------------- */
/* Display                                                                     */
/* -------------------------------------------------------------------------- */

export interface UpcomingUsageLine {
  description: string | null
  priceId: string | null
  quantity: number
  amount: number
  currency: string
}

/**
 * The customer's upcoming invoice, as metered lines and a total: what this
 * period's usage will cost when it closes.
 */
export async function upcomingUsageCharges(customer: UsageCustomer, options: { subscription?: string, meteredPriceIds?: readonly string[] } = {}): Promise<{ total: number, currency: string, lines: UpcomingUsageLine[] }> {
  assertStripeDriver('usage-based billing')
  const invoice = await stripe.invoices.createPreview({ customer: customerId(customer), ...(options.subscription ? { subscription: options.subscription } : {}) })
  const lines: UpcomingUsageLine[] = []
  for (const line of invoice.lines?.data ?? []) {
    const shaped = line as unknown as { pricing?: { price_details?: { price?: string } }, price?: { id?: string, recurring?: { usage_type?: string } } }
    const priceId = shaped.pricing?.price_details?.price ?? shaped.price?.id ?? null
    // Lines name their price in `pricing.price_details` (API 2025-03-31) or in
    // `price` with its usage type (earlier); without the usage type, the
    // caller says which prices are metered.
    const metered = shaped.price?.recurring?.usage_type === 'metered' || (priceId !== null && Boolean(options.meteredPriceIds?.includes(priceId)))
    if (!metered)
      continue
    lines.push({ description: line.description ?? null, priceId, quantity: Number(line.quantity ?? 0), amount: Number(line.amount ?? 0), currency: line.currency })
  }
  return { total: Number(invoice.total ?? 0), currency: invoice.currency, lines }
}
