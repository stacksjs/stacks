import Stripe from 'stripe'
import { db } from '@stacksjs/database/runtime'
import { assertStripeDriver } from '../driver'
import { stripe } from '@stacksjs/payments'
import { stacksIdempotencyKey } from '../idempotency'
import { serializeById } from './serialize'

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
  /** Atomically reserve a path, return false if complete, throw on a conflicting reservation.
   * Without this method, coordination is local to this ledger instance in one process. */
  claimPath?: (id: string, path: BillingPath) => Promise<boolean>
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
// Reported quantities are nonnegative. Reserve the existing primary key with
// a pending marker until add() records the actual quantity and report time.
const PENDING_METER = -1
const PENDING_INVOICE = -2

interface UsageLedgerQueryLike {
  where: (col: string, op: string, val: unknown) => UsageLedgerQueryLike
  select: (cols: string[]) => UsageLedgerQueryLike
  values: (row: Record<string, unknown>) => UsageLedgerQueryLike
  set: (row: Record<string, unknown>) => UsageLedgerQueryLike
  execute: () => Promise<unknown>
  executeTakeFirst: () => Promise<{ quantity?: unknown } | undefined>
}

interface UsageLedgerDbLike {
  selectFrom: (table: string) => UsageLedgerQueryLike
  insertInto: (table: string) => UsageLedgerQueryLike
  updateTable: (table: string) => UsageLedgerQueryLike
}

/** A ledger in the app's database (`payment_usage_reports`, created on first use). */
export function databaseUsageReportLedger(): UsageReportLedger {
  let ready: Promise<void> | undefined
  const ensure = () => ready ??= (async () => {
    await db.unsafe(`CREATE TABLE IF NOT EXISTS ${LEDGER_TABLE} (id VARCHAR(255) PRIMARY KEY, quantity BIGINT NOT NULL, reported_at VARCHAR(32) NOT NULL)`).execute()
  })().catch((error) => {
    ready = undefined
    throw error
  })

  async function readQuantity(id: string): Promise<number | undefined> {
    const primaryDb = db.primary as unknown as UsageLedgerDbLike
    const row = await primaryDb.selectFrom(LEDGER_TABLE).where('id', '=', id).select(['quantity']).executeTakeFirst()
    return row ? Number(row.quantity) : undefined
  }

  async function insert(id: string, quantity: number): Promise<number> {
    try {
      const ledgerDb = db as unknown as UsageLedgerDbLike
      await ledgerDb.insertInto(LEDGER_TABLE).values({ id, quantity, reported_at: new Date().toISOString() }).execute()
      return quantity
    }
    catch (error) {
      const existing = await readQuantity(id)
      if (existing === undefined)
        throw error

      return existing
    }
  }

  return {
    async has(id) {
      await ensure()
      const quantity = await readQuantity(id)
      return quantity !== undefined && quantity >= 0
    },
    async claimPath(id, path) {
      await ensure()
      const marker = path === 'meter' ? PENDING_METER : PENDING_INVOICE
      const existing = await insert(id, marker)
      if (existing >= 0)
        return false
      if (existing !== marker)
        throw pathConflict(existing === PENDING_METER ? 'meter' : 'invoice')

      return true
    },
    async add(id, quantity) {
      await ensure()
      if (!Number.isSafeInteger(quantity) || quantity < 0)
        throw new RangeError('[payments] Reported usage must be a non-negative safe integer.')

      const ledgerDb = db as unknown as UsageLedgerDbLike
      const changed = await ledgerDb.updateTable(LEDGER_TABLE).set({ quantity, reported_at: new Date().toISOString() })
        .where('id', '=', id).where('quantity', '<', 0).execute()
      // Preserve direct ledger.add() calls made without a prior reservation.
      if (!changed && await insert(id, quantity) < 0)
        throw new Error('[payments] The usage slice has a pending reservation.')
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
  /** Optional customer-independent ledger key so changing the paying customer never double-reports a slice. */
  ledgerKey?: string
  /** When the slice ended: the meter event's timestamp. */
  sliceEnd: Date
}

/** Units past the limit that accrued within a slice. */
export function overageWithin(limit: number | null, usedBefore: number, usedThrough: number): number {
  if (!Number.isSafeInteger(usedBefore) || usedBefore < 0 || !Number.isSafeInteger(usedThrough) || usedThrough < usedBefore)
    throw new RangeError('[payments] Usage counters must be non-negative, non-decreasing safe integers.')
  if (limit === null)
    return 0
  if (!Number.isSafeInteger(limit) || limit < 0)
    throw new RangeError('[payments] Usage limit must be null or a non-negative safe integer.')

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
function overageSliceId(slice: OverageSlice): string {
  return slice.ledgerKey
    ? stacksIdempotencyKey('overage', slice.meter, slice.ledgerKey)
    : stacksIdempotencyKey('overage', customerId(slice.customer), slice.meter, slice.slice)
}

// Meter events and invoice items have different provider idempotency keys.
// Serialize both paths through the same ledger check for a given slice.
const serializeSlice = serializeById()

type BillingPath = 'meter' | 'invoice'

// A provider may have accepted a request even if it threw. Keep the choice
// until the ledger confirms success. A custom ledger without a durable claim
// coordinates only callers sharing that ledger instance in this process.
const pendingPaths = new WeakMap<UsageReportLedger, Map<string, BillingPath>>()

function pathConflict(pending: BillingPath): Error {
  return new Error(`[payments] Retry the pending ${pending} operation before switching billing paths.`)
}

async function claimPath(ledger: UsageReportLedger, id: string, path: BillingPath): Promise<boolean> {
  if (ledger.claimPath)
    return ledger.claimPath(id, path)

  const paths = pendingPaths.get(ledger) ?? new Map<string, BillingPath>()
  const pending = paths.get(id)
  if (pending && pending !== path)
    throw pathConflict(pending)

  paths.set(id, path)
  pendingPaths.set(ledger, paths)
  return true
}

async function isReported(ledger: UsageReportLedger, id: string): Promise<boolean> {
  if (!await ledger.has(id))
    return false

  pendingPaths.get(ledger)?.delete(id)
  return true
}

async function completeSlice(ledger: UsageReportLedger, id: string, quantity: number): Promise<void> {
  await ledger.add(id, quantity)
  pendingPaths.get(ledger)?.delete(id)
}

export async function reportOverageSlice(slice: OverageSlice, ledger: UsageReportLedger = databaseUsageReportLedger(), options: ReportOverageSliceOptions = {}): Promise<{ reported: number, skipped: boolean }> {
  const id = overageSliceId(slice)
  return serializeSlice(id, async () => {
    if (await isReported(ledger, id))
      return { reported: 0, skipped: true }

    const quantity = overageWithin(slice.limit, slice.usedBefore, slice.usedThrough)
    if (!await claimPath(ledger, id, 'meter'))
      return { reported: 0, skipped: true }

    if (quantity > 0)
      await (options.report ?? reportUsage)(slice.customer, slice.meter, quantity, { timestamp: slice.sliceEnd, idempotencyKey: id })
    await completeSlice(ledger, id, quantity)
    return { reported: quantity, skipped: false }
  })
}

/* -------------------------------------------------------------------------- */
/* Overage Stripe can no longer meter                                         */
/* -------------------------------------------------------------------------- */

/**
 * Units of a metered price as invoice item lines: `quantity` units following
 * `before` units already billed in the period. A per-unit price is one line;
 * a graduated tiered price is a line per tier the units fall in, plus a tier's
 * flat amount when the units enter it. Volume tiers price every unit of the
 * period by its total and package (`transform_quantity`) prices round per
 * period, so neither can be billed a slice at a time and both are refused.
 */
export function meteredLines(price: Stripe.Price, before: number, quantity: number): Array<{ quantity: number, unitAmount: string, description?: string }> {
  if (quantity <= 0)
    return []
  if (price.transform_quantity)
    throw new Error(`[payments] Price ${price.id} bills packages of units (transform_quantity), which cannot be invoiced a slice at a time.`)

  const amount = (whole: number | null | undefined, decimal: unknown): string | null => {
    if (decimal !== undefined && decimal !== null)
      return String(decimal)

    return typeof whole === 'number' ? String(whole) : null
  }

  if (price.billing_scheme !== 'tiered') {
    const unit = amount(price.unit_amount, price.unit_amount_decimal)
    if (unit === null)
      throw new Error(`[payments] Price ${price.id} has no unit amount.`)

    return [{ quantity, unitAmount: unit }]
  }

  if (price.tiers_mode !== 'graduated')
    throw new Error(`[payments] Price ${price.id} uses volume tiers, which price every unit of the period by its total and cannot be invoiced a slice at a time.`)
  if (!price.tiers?.length)
    throw new Error(`[payments] Price ${price.id} is tiered but its tiers were not loaded (expand \`tiers\`).`)

  const lines: Array<{ quantity: number, unitAmount: string, description?: string }> = []
  const first = before + 1
  const last = before + quantity
  let floor = 0

  for (const tier of price.tiers) {
    const ceiling = tier.up_to ?? Number.POSITIVE_INFINITY
    const from = Math.max(first, floor + 1)
    const to = Math.min(last, ceiling)

    if (from <= to) {
      const unit = amount(tier.unit_amount, tier.unit_amount_decimal)
      if (unit !== null && Number(unit) !== 0)
        lines.push({ quantity: to - from + 1, unitAmount: unit })
      const flat = amount(tier.flat_amount, tier.flat_amount_decimal)
      // A graduated tier's flat amount is charged once, by the unit that enters it.
      if (from === floor + 1 && flat !== null && Number(flat) !== 0)
        lines.push({ quantity: 1, unitAmount: flat, description: 'flat' })
    }

    if (ceiling >= last)
      break

    floor = ceiling
  }

  return lines
}

/** A metered price by id or lookup key (a `config/saas.ts` pricing key), with its tiers. */
async function meteredPrice(price: Stripe.Price | string): Promise<Stripe.Price> {
  if (typeof price !== 'string')
    return price
  if (price.startsWith('price_'))
    return await stripe.prices.retrieve(price, { expand: ['tiers'] })

  const found = (await stripe.prices.list({ lookup_keys: [price], expand: ['data.tiers'] })).data[0]
  if (!found)
    throw new Error(`[payments] Stripe has no price with lookup key "${price}"; run \`buddy stripe:setup\`.`)

  return found
}

export interface InvoiceOverageSliceOptions {
  /** The metered price the units are charged at: a price, its id, or its lookup key. */
  price: Stripe.Price | string
  /** When the slice started; the invoice line's period runs from here to `sliceEnd`. @default sliceEnd */
  sliceStart?: Date
  /** The invoice line's text. @default "<n> units of <meter> over the allowance (<slice>)" */
  description?: string
  /** Kept on each invoice item, beside `stacks_overage` (the slice's ledger id). */
  metadata?: Record<string, string>
}

const OVERAGE_ITEM_KEY = 'stacks_overage'

/**
 * Bill one slice of a period's overage as invoice items, once, for usage Stripe
 * no longer takes as a meter event: the subscription ended, or the period the
 * slice belongs to was already invoiced. Stripe accepts such an event but
 * bills it on no invoice, so `reportOverageSlice` would record it as billed
 * while nothing is charged.
 *
 * The slice's ledger id is the one `reportOverageSlice` uses, so a slice is
 * billed one way or the other, never both. The items wait on the customer
 * until `invoicePendingOverage` puts them on an invoice (or the next invoice
 * Stripe makes takes them).
 */
export async function invoiceOverageSlice(slice: OverageSlice, options: InvoiceOverageSliceOptions, ledger: UsageReportLedger = databaseUsageReportLedger()): Promise<{ reported: number, skipped: boolean, items: string[] }> {
  assertStripeDriver('usage-based billing')
  const id = overageSliceId(slice)
  return serializeSlice(id, () => createOverageItems(id, slice, options, ledger))
}

async function createOverageItems(id: string, slice: OverageSlice, options: InvoiceOverageSliceOptions, ledger: UsageReportLedger): Promise<{ reported: number, skipped: boolean, items: string[] }> {
  const customer = customerId(slice.customer)
  if (await isReported(ledger, id))
    return { reported: 0, skipped: true, items: [] }

  const quantity = overageWithin(slice.limit, slice.usedBefore, slice.usedThrough)
  const items: string[] = []

  if (quantity > 0) {
    const price = await meteredPrice(options.price)
    const product = typeof price.product === 'string' ? price.product : price.product.id
    const before = Math.max(0, slice.usedBefore - (slice.limit ?? 0))
    const end = Math.floor(slice.sliceEnd.getTime() / 1000)
    const start = Math.min(end, Math.floor((options.sliceStart ?? slice.sliceEnd).getTime() / 1000))
    const description = options.description ?? `${quantity} units of ${slice.meter} over the allowance (${slice.slice})`
    const lines = meteredLines(price, before, quantity)
    if (!await claimPath(ledger, id, 'invoice'))
      return { reported: 0, skipped: true, items: [] }

    for (const [index, line] of lines.entries()) {
      const item = await stripe.invoiceItems.create({
        customer,
        currency: price.currency,
        quantity: line.quantity,
        price_data: {
          currency: price.currency,
          product,
          unit_amount_decimal: Stripe.Decimal.from(line.unitAmount),
          ...(price.tax_behavior && price.tax_behavior !== 'unspecified' ? { tax_behavior: price.tax_behavior } : {}),
        },
        description: line.description ? `${description}, ${line.description}` : description,
        period: { start, end },
        metadata: { ...options.metadata, [OVERAGE_ITEM_KEY]: id },
      }, { idempotencyKey: stacksIdempotencyKey('overage.item', id, index) })
      items.push(item.id)
    }
  }
  else if (!await claimPath(ledger, id, 'invoice')) {
    return { reported: 0, skipped: true, items: [] }
  }

  await completeSlice(ledger, id, quantity)
  return { reported: quantity, skipped: false, items }
}

export interface InvoicePendingOverageOptions {
  /** Let Stripe Tax compute the invoice's tax, as the subscription's invoices did. */
  automaticTax?: boolean
  description?: string
  metadata?: Record<string, string>
}

/**
 * Put the overage items `invoiceOverageSlice` left on a customer on an invoice
 * of their own, charged to the customer's default payment method. Returns
 * `null` when there are none. Safe to re-run: the invoice's idempotency key
 * is the set of items it bills, and an item already invoiced is no longer
 * pending.
 */
export async function invoicePendingOverage(customer: UsageCustomer, options: InvoicePendingOverageOptions = {}): Promise<Stripe.Invoice | null> {
  assertStripeDriver('usage-based billing')
  const id = customerId(customer)
  const pending: string[] = []
  let unrelated = false

  for await (const item of stripe.invoiceItems.list({ customer: id, pending: true, limit: 100 })) {
    if (item.metadata?.[OVERAGE_ITEM_KEY])
      pending.push(item.id)
    else
      unrelated = true
  }

  if (pending.length === 0)
    return null
  // "include" collects every pending item for the customer, even those
  // omitted from the key. Do not auto-collect another workflow's items.
  if (unrelated)
    throw new Error('[payments] Cannot invoice overage while unrelated invoice items are pending.')

  return await stripe.invoices.create({
    customer: id,
    collection_method: 'charge_automatically',
    auto_advance: true,
    pending_invoice_items_behavior: 'include',
    ...(options.automaticTax ? { automatic_tax: { enabled: true } } : {}),
    ...(options.description ? { description: options.description } : {}),
    ...(options.metadata ? { metadata: options.metadata } : {}),
  }, { idempotencyKey: stacksIdempotencyKey('overage.invoice', id, ...pending.sort()) })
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
