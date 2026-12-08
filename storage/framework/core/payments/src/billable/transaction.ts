import type { ModelRow, UserModel } from '@stacksjs/orm'
import { config } from '@stacksjs/config'
import { db } from '@stacksjs/database/runtime'
import { isUniqueViolation } from '@stacksjs/error-handling'
import { PaymentTransaction } from '@stacksjs/orm'
import { stripe } from '../drivers/stripe'

type PaymentTransactionsTable = ModelRow<typeof PaymentTransaction>

function resolveExpectedCurrency(product: Record<string, unknown>): string {
  const prodCurrency = typeof product.currency === 'string' && product.currency.trim()
    ? product.currency.trim()
    : undefined
  const cfg = (config as { payment?: { currency?: string }, billing?: { currency?: string } }) || {}
  return (prodCurrency || cfg.payment?.currency || cfg.billing?.currency || process.env.STRIPE_CURRENCY || 'usd').toLowerCase()
}

export interface StoreTransactionOptions {
  brand: string
  provider_id: string
  description?: string
  type?: string
}

export interface ManageTransaction {
  store: (user: UserModel, productId: number, options: StoreTransactionOptions) => Promise<PaymentTransactionsTable | undefined>
  list: (user: UserModel) => Promise<PaymentTransactionsTable[]>
}

export const manageTransaction: ManageTransaction = (() => {
  async function store(user: UserModel, productId: number, options: StoreTransactionOptions): Promise<PaymentTransactionsTable | undefined> {
    const providerId = typeof options.provider_id === 'string' ? options.provider_id.trim() : ''
    if (!providerId) {
      throw new Error('Payment provider_id is required.')
    }

    if (!providerId.startsWith('pi_') && !providerId.startsWith('ch_')) {
      throw new Error('Unsupported payment provider_id; expected a Stripe PaymentIntent (pi_) or Charge (ch_) identifier.')
    }

    if (!user?.stripe_id || typeof user.stripe_id !== 'string') {
      throw new Error('User does not have a Stripe customer ID.')
    }

    const product = await db.selectFrom('payment_products').where('id', '=', productId).selectAll().executeTakeFirst()

    if (!product) {
      throw new Error(`Payment product with id ${productId} not found.`)
    }

    // Refuse duplicate recording of an already-settled provider payment ID.
    const existing = await db
      .selectFrom('payment_transactions')
      .where('provider_id', '=', providerId)
      .selectAll()
      .executeTakeFirst()
    if (existing) {
      throw new Error(`Payment transaction for provider_id ${providerId} already exists.`)
    }

    const expectedAmount = Number(product.unit_price)
    const expectedCurrency = resolveExpectedCurrency(product as Record<string, unknown>)

    if (providerId.startsWith('pi_')) {
      const intent = await stripe.paymentIntents.retrieve(providerId)
      const intentCustomer = typeof intent.customer === 'string' ? intent.customer : intent.customer?.id
      if (intent.status !== 'succeeded') {
        throw new Error(`PaymentIntent ${providerId} is not succeeded (status: ${intent.status}).`)
      }
      if (!intentCustomer || intentCustomer !== user.stripe_id) {
        throw new Error('PaymentIntent does not belong to this customer.')
      }
      if (!intent.currency || intent.currency.toLowerCase() !== expectedCurrency) {
        throw new Error(`PaymentIntent currency (${intent.currency ?? 'unknown'}) does not match expected currency (${expectedCurrency}).`)
      }
      if (Number.isFinite(expectedAmount) && intent.amount !== expectedAmount && intent.amount_received !== expectedAmount) {
        throw new Error('PaymentIntent amount does not match the product price.')
      }
    }
    else {
      const charge = await stripe.charges.retrieve(providerId)
      const chargeCustomer = typeof charge.customer === 'string' ? charge.customer : charge.customer?.id
      if (!charge.paid || charge.status !== 'succeeded') {
        throw new Error(`Charge ${providerId} is not paid.`)
      }
      if (!chargeCustomer || chargeCustomer !== user.stripe_id) {
        throw new Error('Charge does not belong to this customer.')
      }
      if (!charge.currency || charge.currency.toLowerCase() !== expectedCurrency) {
        throw new Error(`Charge currency (${charge.currency ?? 'unknown'}) does not match expected currency (${expectedCurrency}).`)
      }
      if (Number.isFinite(expectedAmount) && charge.amount !== expectedAmount) {
        throw new Error('Charge amount does not match the product price.')
      }
    }

    const data = {
      name: product.name,
      description: options.description ?? '',
      amount: product.unit_price,
      brand: options.brand,
      type: options.type ?? 'one-time',
      provider_id: providerId,
      user_id: user.id,
    }

    let createdTransaction: unknown
    try {
      const insertBuilder = db.insertInto('payment_transactions').values(data) as unknown as {
        returningAll?: () => { executeTakeFirst: () => Promise<unknown> }
        executeTakeFirst: () => Promise<unknown>
      }
      createdTransaction = typeof insertBuilder.returningAll === 'function'
        ? await insertBuilder.returningAll().executeTakeFirst()
        : await insertBuilder.executeTakeFirst()
    }
    catch (error) {
      if (isUniqueViolation(error)) {
        throw new Error(`Payment transaction for provider_id ${providerId} already exists.`)
      }
      throw error
    }

    if (!createdTransaction)
      throw new Error('Failed to insert payment transaction')

    if (typeof createdTransaction === 'object' && createdTransaction !== null && 'provider_id' in createdTransaction) {
      return createdTransaction as unknown as PaymentTransactionsTable
    }

    const rawId = (createdTransaction as { id?: unknown, insertId?: unknown, lastInsertRowid?: unknown }).id
      ?? (createdTransaction as { insertId?: unknown }).insertId
      ?? (createdTransaction as { lastInsertRowid?: unknown }).lastInsertRowid
    const numericId = rawId != null ? Number(rawId) : Number.NaN
    const transaction = Number.isSafeInteger(numericId) && numericId > 0
      ? await db.selectFrom('payment_transactions').where('id', '=', numericId).selectAll().executeTakeFirst()
      : await db.selectFrom('payment_transactions').where('provider_id', '=', providerId).selectAll().executeTakeFirst()

    return transaction as unknown as PaymentTransactionsTable | undefined
  }

  async function list(user: UserModel): Promise<PaymentTransactionsTable[]> {
    const transaction = await db.selectFrom('payment_transactions').where('user_id', '=', user.id).selectAll().execute()

    return transaction as unknown as PaymentTransactionsTable[]
  }

  return { store, list }
})()
