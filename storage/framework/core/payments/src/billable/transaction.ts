import type { ModelRow, UserModel } from '@stacksjs/orm'
import { db } from '@stacksjs/database/runtime'
import { PaymentTransaction } from '@stacksjs/orm'
import { stripe } from '../drivers/stripe'

type PaymentTransactionsTable = ModelRow<typeof PaymentTransaction>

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
    if (!options.provider_id) {
      throw new Error('Payment provider_id is required.')
    }

    const product = await db.selectFrom('payment_products').where('id', '=', productId).selectAll().executeTakeFirst()

    if (!product) {
      throw new Error(`Payment product with id ${productId} not found.`)
    }

    // Refuse duplicate recording of an already-settled provider payment ID.
    const existing = await db
      .selectFrom('payment_transactions')
      .where('provider_id', '=', options.provider_id)
      .selectAll()
      .executeTakeFirst()
    if (existing) {
      throw new Error(`Payment transaction for provider_id ${options.provider_id} already exists.`)
    }

    const expectedAmount = Number(product.unit_price)
    if (options.provider_id.startsWith('pi_')) {
      const intent = await stripe.paymentIntents.retrieve(options.provider_id)
      const intentCustomer = typeof intent.customer === 'string' ? intent.customer : intent.customer?.id
      if (intent.status !== 'succeeded') {
        throw new Error(`PaymentIntent ${options.provider_id} is not succeeded (status: ${intent.status}).`)
      }
      if (user.stripe_id && intentCustomer && intentCustomer !== user.stripe_id) {
        throw new Error('PaymentIntent does not belong to this customer.')
      }
      if (Number.isFinite(expectedAmount) && intent.amount !== expectedAmount && intent.amount_received !== expectedAmount) {
        throw new Error('PaymentIntent amount does not match the product price.')
      }
    }
    else if (options.provider_id.startsWith('ch_')) {
      const charge = await stripe.charges.retrieve(options.provider_id)
      const chargeCustomer = typeof charge.customer === 'string' ? charge.customer : charge.customer?.id
      if (!charge.paid || charge.status !== 'succeeded') {
        throw new Error(`Charge ${options.provider_id} is not paid.`)
      }
      if (user.stripe_id && chargeCustomer && chargeCustomer !== user.stripe_id) {
        throw new Error('Charge does not belong to this customer.')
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
      provider_id: options.provider_id,
      user_id: user.id,
    }

    const createdTransaction = await db.insertInto('payment_transactions').values(data).executeTakeFirst()
    if (!createdTransaction)
      throw new Error('Failed to insert payment transaction')

    const transaction = await db.selectFrom('payment_transactions').where('id', '=', Number(createdTransaction.insertId)).selectAll().executeTakeFirst()

    return transaction as unknown as PaymentTransactionsTable | undefined
  }

  async function list(user: UserModel): Promise<PaymentTransactionsTable[]> {
    const transaction = await db.selectFrom('payment_transactions').where('user_id', '=', user.id).selectAll().execute()

    return transaction as unknown as PaymentTransactionsTable[]
  }

  return { store, list }
})()
