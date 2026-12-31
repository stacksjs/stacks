import type { Selectable } from '@stacksjs/database/runtime'
import type { ModelRow, UserModel } from '@stacksjs/orm'
import type Stripe from 'stripe'
import { db } from '@stacksjs/database/runtime'
import { PaymentMethod } from '@stacksjs/orm'
import { stripe } from '../drivers/stripe'
import { manageCustomer } from './customer'

type PaymentMethodInstance = NonNullable<Awaited<ReturnType<typeof PaymentMethod.find>>>
type PaymentMethodsTable = ModelRow<typeof PaymentMethod>

export interface ManagePaymentMethod {
  addPaymentMethod: (user: UserModel, paymentMethod: string | Stripe.PaymentMethod) => Promise<Stripe.Response<Stripe.PaymentMethod>>
  updatePaymentMethod: (user: UserModel, paymentMethodId: string, updateParams?: Stripe.PaymentMethodUpdateParams) => Promise<Stripe.Response<Stripe.PaymentMethod>>
  setUserDefaultPayment: (user: UserModel, paymentMethodId: string) => Promise<Stripe.Response<Stripe.Customer>>
  setDefaultPaymentMethod: (user: UserModel, paymentMethodId: number) => Promise<Stripe.Response<Stripe.Customer>>
  storePaymentMethod: (user: UserModel, paymentMethodId: Stripe.PaymentMethod) => Promise<PaymentMethodInstance>
  deletePaymentMethod: (user: UserModel, paymentMethodId: string | number) => Promise<Stripe.Response<Stripe.PaymentMethod>>
  retrievePaymentMethod: (user: UserModel, paymentMethodId: number) => Promise<PaymentMethodInstance | undefined>
  retrieveDefaultPaymentMethod: (user: UserModel) => Promise<PaymentMethodInstance | undefined>
  listPaymentMethods: (user: UserModel, cardType?: string) => Promise<Selectable<PaymentMethodsTable>[]>
}

export const managePaymentMethod: ManagePaymentMethod = (() => {
  async function addPaymentMethod(user: UserModel, paymentMethod: string | Stripe.PaymentMethod): Promise<Stripe.Response<Stripe.PaymentMethod>> {
    if (!manageCustomer.hasStripeId(user)) {
      throw new Error('Customer does not exist in Stripe')
    }

    let stripePaymentMethod

    if (typeof paymentMethod === 'string') {
      stripePaymentMethod = await stripe.paymentMethods.retrieve(paymentMethod)
    }
    else {
      stripePaymentMethod = paymentMethod
    }

    const existingCustomer = typeof stripePaymentMethod.customer === 'string'
      ? stripePaymentMethod.customer
      : stripePaymentMethod.customer?.id

    if (existingCustomer && existingCustomer !== user.stripe_id) {
      throw new Error('Payment method does not belong to this customer')
    }

    if (existingCustomer !== user.stripe_id) {
      stripePaymentMethod = await stripe.paymentMethods.attach(stripePaymentMethod.id, {
        customer: user.stripe_id!,
      })
    }

    await storePaymentMethod(user, stripePaymentMethod)

    return stripePaymentMethod as Stripe.Response<Stripe.PaymentMethod>
  }

  async function setUserDefaultPayment(user: UserModel, paymentMethodId: string): Promise<Stripe.Response<Stripe.Customer>> {
    if (!manageCustomer.hasStripeId(user)) {
      throw new Error('Customer does not exist in Stripe')
    }

    const paymentMethod = await stripe.paymentMethods.retrieve(paymentMethodId)

    const paymentMethodModel = await db
      .selectFrom('payment_methods')
      .where('provider_id', '=', paymentMethodId)
      .where('user_id', '=', user.id)
      .selectAll()
      .executeTakeFirst()

    if (!user.stripe_id) {
      throw new Error('User has no Stripe ID')
    }

    if (paymentMethod.customer && paymentMethod.customer !== user.stripe_id) {
      throw new Error('Payment method does not belong to this customer')
    }

    if (!paymentMethod.customer) {
      await stripe.paymentMethods.attach(paymentMethod.id, {
        customer: user.stripe_id,
      })
    }

    const updatedCustomer = await stripe.customers.update(user.stripe_id, {
      invoice_settings: {
        default_payment_method: paymentMethodId,
      },
    })

    const flipDefault = async (executor: typeof db): Promise<void> => {
      await executor.updateTable('payment_methods').set({ is_default: false }).where('user_id', '=', user.id).executeTakeFirst()

      if (paymentMethodModel) {
        await executor
          .updateTable('payment_methods')
          .set({ is_default: true })
          .where('id', '=', paymentMethodModel.id)
          .where('user_id', '=', user.id)
          .executeTakeFirst()
      }
    }

    if (typeof (db as { transaction?: unknown }).transaction === 'function')
      await (db as unknown as { transaction: (fn: (tx: typeof db) => Promise<void>) => Promise<void> }).transaction(flipDefault)
    else
      await flipDefault(db)

    return updatedCustomer
  }

  async function setDefaultPaymentMethod(user: UserModel, paymentId: number): Promise<Stripe.Response<Stripe.Customer>> {
    if (!manageCustomer.hasStripeId(user)) {
      throw new Error('Customer does not exist in Stripe')
    }

    const pm = await db
      .selectFrom('payment_methods')
      .where('id', '=', paymentId)
      .where('user_id', '=', user.id)
      .selectAll()
      .executeTakeFirst()

    if (!pm?.provider_id) {
      throw new Error(`Payment method with id ${paymentId} not found`)
    }

    const paymentMethod = await stripe.paymentMethods.retrieve(String(pm.provider_id))

    if (!user.stripe_id) {
      throw new Error('User has no Stripe ID')
    }

    if (paymentMethod.customer && paymentMethod.customer !== user.stripe_id) {
      throw new Error('Payment method does not belong to this customer')
    }

    if (!paymentMethod.customer) {
      await stripe.paymentMethods.attach(paymentMethod.id, {
        customer: user.stripe_id,
      })
    }

    const updatedCustomer = await stripe.customers.update(user.stripe_id, {
      invoice_settings: {
        default_payment_method: String(pm.provider_id),
      },
    })

    const flipDefault = async (executor: typeof db): Promise<void> => {
      await executor.updateTable('payment_methods').set({ is_default: false }).where('user_id', '=', user.id).executeTakeFirst()
      await executor
        .updateTable('payment_methods')
        .set({ is_default: true })
        .where('id', '=', paymentId)
        .where('user_id', '=', user.id)
        .executeTakeFirst()
    }

    if (typeof (db as { transaction?: unknown }).transaction === 'function')
      await (db as unknown as { transaction: (fn: (tx: typeof db) => Promise<void>) => Promise<void> }).transaction(flipDefault)
    else
      await flipDefault(db)

    return updatedCustomer
  }

  async function storePaymentMethod(user: UserModel, paymentMethod: Stripe.PaymentMethod): Promise<PaymentMethodInstance> {
    if (!manageCustomer.hasStripeId(user)) {
      throw new Error('Customer does not exist in Stripe')
    }

    if (!paymentMethod.card?.brand || !paymentMethod.card?.exp_year || !paymentMethod.card?.exp_month) {
      throw new Error('Invalid payment method: missing required card details')
    }

    // last4 is an opaque identifier, not a quantity. Casting to Number
    // silently drops leading zeros — a card ending in "0042" was being
    // stored as 42 and rendered as "•••• 42" instead of "•••• 0042",
    // which both looked wrong and broke the "match the card on file"
    // re-charge comparison. Keep it as a string everywhere.
    const method = {
      type: 'card',
      lastFour: String(paymentMethod.card.last4),
      brand: paymentMethod.card.brand,
      expYear: paymentMethod.card.exp_year,
      expMonth: paymentMethod.card.exp_month,
      user_id: user.id,
      providerId: paymentMethod.id,
    }

    const existingCustomer = typeof paymentMethod.customer === 'string'
      ? paymentMethod.customer
      : paymentMethod.customer?.id

    if (existingCustomer && existingCustomer !== user.stripe_id) {
      throw new Error('Payment method does not belong to this customer')
    }

    if (existingCustomer !== user.stripe_id) {
      await stripe.paymentMethods.attach(paymentMethod.id, {
        customer: user.stripe_id!,
      })
    }

    const model = await PaymentMethod.create(method)

    return model as unknown as PaymentMethodInstance
  }

  async function deletePaymentMethod(user: UserModel, paymentMethodId: string | number): Promise<Stripe.Response<Stripe.PaymentMethod>> {
    if (!manageCustomer.hasStripeId(user)) {
      throw new Error('Customer does not exist in Stripe')
    }

    // Support both numeric database IDs and Stripe payment method ID strings (pm_xxx),
    // always scoped to the authenticated user's rows.
    const pm = typeof paymentMethodId === 'string'
      ? await db
          .selectFrom('payment_methods')
          .where('provider_id', '=', paymentMethodId)
          .where('user_id', '=', user.id)
          .selectAll()
          .executeTakeFirst()
      : await db
          .selectFrom('payment_methods')
          .where('id', '=', paymentMethodId)
          .where('user_id', '=', user.id)
          .selectAll()
          .executeTakeFirst()

    if (!pm?.provider_id) {
      throw new Error(`Payment method with id ${paymentMethodId} not found`)
    }

    const paymentMethod = await stripe.paymentMethods.retrieve(String(pm.provider_id))

    if (paymentMethod.customer !== user.stripe_id) {
      throw new Error('Payment method does not belong to this customer')
    }

    // Detach in Stripe first so a Stripe API failure never leaves an orphaned
    // live payment method on Stripe after the local DB row was already removed.
    const detached = await stripe.paymentMethods.detach(String(pm.provider_id))

    await db
      .deleteFrom('payment_methods')
      .where('id', '=', pm.id)
      .where('user_id', '=', user.id)
      .execute()

    return detached
  }

  async function updatePaymentMethod(user: UserModel, paymentMethodId: string, updateParams?: Stripe.PaymentMethodUpdateParams): Promise<Stripe.Response<Stripe.PaymentMethod>> {
    if (!manageCustomer.hasStripeId(user)) {
      throw new Error('Customer does not exist in Stripe')
    }

    const paymentMethod = await stripe.paymentMethods.retrieve(paymentMethodId)

    if (paymentMethod.customer !== user.stripe_id) {
      throw new Error('Payment method does not belong to this customer')
    }

    return await stripe.paymentMethods.update(paymentMethodId, updateParams)
  }

  async function listPaymentMethods(
    user: UserModel,
  ): Promise<Selectable<PaymentMethodsTable>[]> {
    if (!manageCustomer.hasStripeId(user)) {
      throw new Error('Customer does not exist in Stripe')
    }

    const paymentMethods = await db.selectFrom('payment_methods').selectAll().where('user_id', '=', user.id).execute()

    return paymentMethods as unknown as Selectable<PaymentMethodsTable>[]
  }

  async function retrievePaymentMethod(user: UserModel, paymentMethodId: number): Promise<PaymentMethodInstance | undefined> {
    if (!manageCustomer.hasStripeId(user)) {
      throw new Error('Customer does not exist in Stripe')
    }

    const paymentMethod = await db
      .selectFrom('payment_methods')
      .where('id', '=', paymentMethodId)
      .where('user_id', '=', user.id)
      .selectAll()
      .executeTakeFirst()

    return paymentMethod as unknown as PaymentMethodInstance | undefined
  }

  async function retrieveDefaultPaymentMethod(user: UserModel): Promise<PaymentMethodInstance | undefined> {
    if (!manageCustomer.hasStripeId(user)) {
      throw new Error('Customer does not exist in Stripe')
    }

    const paymentMethod = await PaymentMethod.where('user_id', user.id)
      .where('is_default', true)
      .first()

    return paymentMethod as unknown as PaymentMethodInstance | undefined
  }

  return { addPaymentMethod, deletePaymentMethod, retrieveDefaultPaymentMethod, updatePaymentMethod, listPaymentMethods, setDefaultPaymentMethod, storePaymentMethod, retrievePaymentMethod, setUserDefaultPayment }
})()
