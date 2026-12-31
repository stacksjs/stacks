/**
 * Discounts as a store keeps them: `discounts` rows (automatic or by code,
 * including buy X get Y, volume tiers and free shipping) and the older
 * `coupons`, priced through the pure engine in `./engine`.
 *
 * ```ts
 * import { discounts } from '@stacksjs/commerce'
 *
 * const priced = await discounts.price({ lines, codes: ['WELCOME10'], shipping: 500 })
 * priced.total          // what to charge, before tax
 * priced.applied        // what was applied, for the order and the receipt
 * priced.rejectedCodes  // why a code did nothing, for the checkout to say
 *
 * // Once the order is placed, count the uses. Atomic, limit enforced in SQL.
 * await discounts.redeemApplied(priced.applied)
 * ```
 */

import type { ApplyDiscountsInput, AppliedDiscount, DiscountResult, DiscountRule, DiscountTarget, VolumeTier } from './engine'
import type { CouponRow, DiscountRow } from './rules'
import { db, getDatabaseDialect, mutationCount, sqlHelpers } from '@stacksjs/database/runtime'
import { env } from '@stacksjs/env'
import { formatDate } from '@stacksjs/orm'
import { applyDiscounts } from './engine'
import { isMissingTableError } from '../utils/missing-table'
import { COUPON_PREFIX, DISCOUNT_PREFIX, readableRules, ruleFromDiscount, truthy } from './rules'

export * from './engine'
export * from './rules'

export interface DiscountQueryConnection {
  selectFrom: (_table: 'discounts' | 'coupons') => {
    whereNull: (_column: 'code') => {
      orWhere: (_column: 'code', _op: '=', _value: string) => {
        selectAll: () => {
          execute: () => Promise<unknown[]> | unknown[]
        }
      }
    }
  }
  unsafe: (_query: string, _params?: unknown[]) => {
    execute: () => Promise<unknown[]> | unknown[]
  }
}

export interface DiscountUnsafeConnection {
  unsafe: (_query: string, _params?: unknown[]) => unknown
}

export interface FetchRulesOptions {
  /** Codes the shopper entered; their discounts and coupons are loaded with the automatic ones. */
  codes?: readonly string[]
  /** Load matching coupons as well. Default true. */
  includeCoupons?: boolean
  /** Read through this connection instead of the shared one. */
  connection?: DiscountQueryConnection
}

/** The rows, or none when the table has not been migrated. Any other failure throws. */
async function rowsOrNone<Row>(read: () => Promise<Row[]>): Promise<Row[]> {
  try {
    return await read()
  }
  catch (error) {
    if (isMissingTableError(error))
      return []

    throw error
  }
}

/**
 * The rules a basket could use: every active automatic discount, plus the
 * discounts and coupons whose codes were entered. The engine still checks
 * dates, limits and minimums; this only keeps the query small.
 *
 * An app that has not migrated the tables has no discounts. A database that
 * fails otherwise throws: pricing the basket without its discounts would
 * charge more than the shopper was shown.
 */
export async function fetchRules(options: FetchRulesOptions = {}): Promise<DiscountRule[]> {
  const conn: DiscountQueryConnection = options.connection ?? db
  const codes = [...new Set((options.codes ?? []).map(c => String(c).trim()).filter(Boolean))]

  const automatic = await rowsOrNone<DiscountRow>(async () => await conn.selectFrom('discounts').whereNull('code').orWhere('code', '=', '').selectAll().execute() as DiscountRow[])
  const coded = await rowsOrNone(() => fetchByCode<DiscountRow>('discounts', codes, conn))
  const coupons = options.includeCoupons === false ? [] : await rowsOrNone(() => fetchByCode<CouponRow>('coupons', codes, conn))

  return readableRules([...automatic.filter(row => row.is_active == null || truthy(row.is_active)), ...coded], coupons)
}

/**
 * The rows of `table` whose code is one of `codes`, whatever its case.
 *
 * Asked of the database. Every code a store ever issued used to be read and
 * compared here, on each cart page and each checkout.
 */
export async function fetchByCode<Row extends { code?: string | null }>(table: 'discounts' | 'coupons', codes: readonly string[], conn: Pick<DiscountQueryConnection, 'unsafe'> = db): Promise<Row[]> {
  const typed = [...new Set(codes.map(code => String(code).trim()).filter(Boolean))]
  if (typed.length === 0)
    return []

  const wanted = new Set(typed.map(code => code.toUpperCase()))
  // SQLite's UPPER() leaves accented letters alone, so a code is also looked
  // for as it was typed and in capitals.
  const exact = [...new Set([...typed, ...wanted])]
  const { param } = sqlHelpers(getDatabaseDialect())
  const list = (count: number, from: number) => Array.from({ length: count }, (_, index) => param(from + index)).join(', ')
  const rows = await conn.unsafe(
    `SELECT * FROM ${table} WHERE UPPER(code) IN (${list(wanted.size, 1)}) OR code IN (${list(exact.length, wanted.size + 1)})`,
    [...wanted, ...exact],
  ).execute() as Row[]
  return rows.filter(row => row.code && wanted.has(row.code.toUpperCase()))
}

export interface PriceInput extends Omit<ApplyDiscountsInput, 'rules'> {
  /** Rules to use instead of loading them. */
  rules?: readonly DiscountRule[]
  includeCoupons?: boolean
}

/** Price a basket against the store's discounts. */
export async function price(input: PriceInput): Promise<DiscountResult> {
  const rules = input.rules ?? await fetchRules({ codes: input.codes, includeCoupons: input.includeCoupons })
  return applyDiscounts({ ...input, rules })
}

export type RedeemOutcome =
  | { ruleId: string | number, ok: true }
  | { ruleId: string | number, ok: false, reason: 'limit-reached' | 'not-found' | 'inactive' | 'expired' | 'not-stored' }

class AtomicRedeemRollback extends Error {
  constructor(readonly outcomes: RedeemOutcome[]) {
    super('Atomic discount redemption rolled back')
  }
}

/**
 * Atomically count one use of every applied discount and coupon that came from
 * the database inside a single transaction. If any stacked discount or coupon
 * fails to redeem (e.g. usage limit reached, expired, inactive), the entire
 * transaction rolls back so earlier `usage_count` increments are never leaked.
 */
export async function redeemApplied(applied: readonly Pick<AppliedDiscount, 'ruleId'>[]): Promise<RedeemOutcome[]> {
  if (applied.length === 0)
    return []

  const { redeem } = await import('../coupons/update')

  try {
    return await db.transaction(async (trx) => {
      const outcomes: RedeemOutcome[] = []
      let anyFailed = false

      for (const { ruleId } of applied) {
        const key = String(ruleId)

        if (key.startsWith(DISCOUNT_PREFIX)) {
          const ok = await redeemDiscount(Number(key.slice(DISCOUNT_PREFIX.length)), trx)

          if (ok) {
            outcomes.push({ ruleId, ok: true })
          }
          else {
            anyFailed = true
            outcomes.push({ ruleId, ok: false, reason: 'limit-reached' })
          }
        }
        else if (key.startsWith(COUPON_PREFIX)) {
          const result = await redeem(Number(key.slice(COUPON_PREFIX.length)), trx)

          if (result.ok) {
            outcomes.push({ ruleId, ok: true })
          }
          else {
            anyFailed = true
            outcomes.push({ ruleId, ok: false, reason: result.reason })
          }
        }
        else {
          anyFailed = true
          outcomes.push({ ruleId, ok: false, reason: 'not-stored' })
        }
      }

      if (anyFailed)
        throw new AtomicRedeemRollback(outcomes)

      return outcomes
    })
  }
  catch (err) {
    if (err instanceof AtomicRedeemRollback)
      return err.outcomes

    throw err
  }
}

/** Count one use of a `discounts` row, refusing past its limit or outside its dates. */
export async function redeemDiscount(id: number, conn: DiscountUnsafeConnection = db): Promise<boolean> {
  const dialectName = getDatabaseDialect()
  const dialect = sqlHelpers(dialectName)
  const p = dialect.param
  const nowDate = new Date()
  const now = formatDate(nowDate)
  const compareDate = dialectName === 'postgres' ? nowDate.toISOString().slice(0, 10) : now
  const statement = await conn.unsafe(
    `UPDATE discounts
    SET usage_count = COALESCE(usage_count, 0) + 1, updated_at = ${p(1)}
    WHERE id = ${p(2)}
      AND (usage_limit IS NULL OR COALESCE(usage_count, 0) < usage_limit)
      AND (is_active IS NULL OR is_active = ${dialect.boolTrue})
      AND (starts_at IS NULL OR starts_at <= ${p(3)})
      AND (ends_at IS NULL OR ends_at >= ${p(4)})`,
    [now, id, compareDate, compareDate],
  )
  return mutationCount(statement) > 0
}

export interface NewDiscount {
  title: string
  code?: string | null
  type: 'percentage' | 'fixed_amount' | 'buy_x_get_y' | 'volume' | 'free_shipping'
  value?: number
  scope?: 'product' | 'order' | null
  perItem?: boolean
  target?: DiscountTarget | null
  buyQuantity?: number | null
  buyTarget?: DiscountTarget | null
  getQuantity?: number | null
  getTarget?: DiscountTarget | null
  getPercent?: number | null
  maxApplications?: number | null
  tiers?: readonly VolumeTier[] | null
  maxShipping?: number | null
  minimumSubtotal?: number | null
  minimumQuantity?: number | null
  maxAmount?: number | null
  combinesWith?: { product?: boolean, order?: boolean, shipping?: boolean }
  usageLimit?: number | null
  isActive?: boolean
  startsAt?: string | null
  endsAt?: string | null
}

/**
 * Create a discount. The rule is validated through the engine first, so a
 * discount that could not price a basket is refused here rather than at a
 * shopper's checkout.
 */
export async function store(input: NewDiscount): Promise<DiscountRow> {
  const { randomUUIDv7 } = await import('bun')
  const now = formatDate(new Date())
  const uuid = randomUUIDv7()
  const values = {
    uuid,
    title: input.title,
    code: input.code?.trim() || null,
    type: input.type,
    value: input.value ?? 0,
    scope: input.scope ?? null,
    per_item: Boolean(input.perItem),
    target: input.target ? JSON.stringify(input.target) : null,
    buy_quantity: input.buyQuantity ?? null,
    buy_target: input.buyTarget ? JSON.stringify(input.buyTarget) : null,
    get_quantity: input.getQuantity ?? null,
    get_target: input.getTarget ? JSON.stringify(input.getTarget) : null,
    get_percent: input.getPercent ?? null,
    max_applications: input.maxApplications ?? null,
    tiers: input.tiers ? JSON.stringify(input.tiers) : null,
    max_shipping: input.maxShipping ?? null,
    minimum_subtotal: input.minimumSubtotal ?? null,
    minimum_quantity: input.minimumQuantity ?? null,
    max_amount: input.maxAmount ?? null,
    combines_with_product: Boolean(input.combinesWith?.product),
    combines_with_order: Boolean(input.combinesWith?.order),
    combines_with_shipping: Boolean(input.combinesWith?.shipping),
    usage_limit: input.usageLimit ?? null,
    usage_count: 0,
    is_active: input.isActive ?? true,
    starts_at: input.startsAt ?? null,
    ends_at: input.endsAt ?? null,
    created_at: now,
    updated_at: now,
  }

  // Throws a TypeError naming the problem when the rule is unusable.
  applyDiscounts({ lines: [], rules: [ruleFromDiscount({ id: 0, ...values } as DiscountRow)] })

  await db.insertInto('discounts').values(values).execute()
  const row = await db.selectFrom('discounts').where('uuid', '=', uuid).selectAll().executeTakeFirst()
  if (!row)
    throw new Error('Discount insert could not be read back.')

  return row as unknown as DiscountRow
}

/** Every discount, newest first. */
export async function fetchAll(): Promise<DiscountRow[]> {
  return await db.selectFrom('discounts').selectAll().orderBy('id', 'desc').execute() as unknown as DiscountRow[]
}

/** One discount by id. */
export async function fetchById(id: number): Promise<DiscountRow | undefined> {
  return await db.selectFrom('discounts').where('id', '=', id).selectAll().executeTakeFirst() as unknown as DiscountRow | undefined
}

/** Switch a discount off. Answers whether a row changed. */
export async function deactivate(id: number): Promise<boolean> {
  const result = await db
    .updateTable('discounts')
    .set({ is_active: false, updated_at: formatDate(new Date()) })
    .where('id', '=', id)
    .executeTakeFirst()
  return mutationCount(result) > 0
}
