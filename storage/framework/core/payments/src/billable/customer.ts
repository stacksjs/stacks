
import type { UserModel } from '@stacksjs/orm'
import type { StripeCustomerOptions } from '@stacksjs/types'
import type Stripe from 'stripe'
import { stripe } from '../drivers/stripe'
import { billableKeyParts, freshIdempotencyKey, stacksIdempotencyKey } from '../idempotency'

export interface ManageCustomer {
  stripeId: (user: UserModel) => string
  hasStripeId: (user: UserModel) => boolean
  createStripeCustomer: (user: UserModel, options: Stripe.CustomerCreateParams) => Promise<Stripe.Response<Stripe.Customer>>
  updateStripeCustomer: (user: UserModel, options: Stripe.CustomerUpdateParams) => Promise<Stripe.Response<Stripe.Customer>>
  createOrGetStripeUser: (user: UserModel, options: Stripe.CustomerCreateParams) => Promise<Stripe.Response<Stripe.Customer>>
  retrieveStripeUser: (user: UserModel) => Promise<Stripe.Response<Stripe.Customer> | undefined>
  createOrUpdateStripeUser: (user: UserModel, options: Stripe.CustomerCreateParams) => Promise<Stripe.Response<Stripe.Customer>>
  deleteStripeUser: (user: UserModel) => Promise<Stripe.Response<Stripe.DeletedCustomer>>
  syncStripeCustomerDetails: (user: UserModel, options: StripeCustomerOptions) => Promise<Stripe.Response<Stripe.Customer>>
}

export const manageCustomer: ManageCustomer = (() => {
  function stripeId(user: UserModel): string {
    return user.stripe_id || ''
  }

  function stripeAddress(options: StripeCustomerOptions): Stripe.AddressParam | undefined {
    if (!options.address) return undefined

    const address: Stripe.AddressParam = {}
    if (options.address.line1 !== undefined) address.line1 = options.address.line1
    if (options.address.line2 !== undefined) address.line2 = options.address.line2
    if (options.address.city !== undefined) address.city = options.address.city
    if (options.address.state !== undefined) address.state = options.address.state
    if (options.address.postal_code !== undefined) address.postal_code = options.address.postal_code
    if (options.address.country !== undefined) address.country = options.address.country
    return Object.keys(address).length > 0 ? address : undefined
  }

  function stripePreferredLocales(): string[] {
    return []
  }

  function stripeMetadata(metadata: Stripe.Emptyable<Stripe.MetadataParam>): Stripe.Emptyable<Stripe.MetadataParam> {
    return metadata
  }

  function hasStripeId(user: UserModel): boolean {
    return Boolean(user.stripe_id)
  }

  async function createStripeCustomerInternal(
    user: UserModel,
    options: Stripe.CustomerCreateParams = {},
    recreate = false,
  ): Promise<Stripe.Response<Stripe.Customer>> {
    if (!recreate && hasStripeId(user)) {
      throw new Error('Customer already created')
    }

    const params: Stripe.CustomerCreateParams = { ...options }

    if (!params.name && stripeName(user)) {
      params.name = stripeName(user)
    }

    if (!params.email && stripeEmail(user)) {
      params.email = stripeEmail(user)
    }

    // Use a fresh key when recreating after a 404/deleted Stripe customer so
    // Stripe never replays the deleted customer from a cached 24h idempotency key.
    const idempotencyKey = recreate
      ? freshIdempotencyKey('customer.recreate', ...billableKeyParts(user))
      : stacksIdempotencyKey('customer.create', ...billableKeyParts(user))

    const customer = await stripe.customers.create(params, { idempotencyKey })

    // Optional on a `Payer`: a plain object without one still gets its charge.
    await (user as { update?: (values: Record<string, unknown>) => unknown }).update?.({ stripe_id: customer.id })

    return customer
  }

  async function createStripeCustomer(user: UserModel, options: Stripe.CustomerCreateParams = {}): Promise<Stripe.Response<Stripe.Customer>> {
    return await createStripeCustomerInternal(user, options, false)
  }

  async function updateStripeCustomer(user: UserModel, options: Stripe.CustomerUpdateParams = {}): Promise<Stripe.Response<Stripe.Customer>> {
    if (!user.stripe_id) {
      throw new Error('User does not have a Stripe customer ID. Create a customer first.')
    }

    // Fresh key per update invocation: a static key per (user.id, stripe_id)
    // triggered Stripe 24h IdempotencyError on any second update with different fields.
    const customer = await stripe.customers.update(user.stripe_id, options, {
      idempotencyKey: freshIdempotencyKey('customer.update', user.id, user.stripe_id),
    })

    return customer
  }

  async function deleteStripeUser(user: UserModel): Promise<Stripe.Response<Stripe.DeletedCustomer>> {
    if (!hasStripeId(user)) {
      throw new Error('User does not have a Stripe ID')
    }

    try {
      if (!user.stripe_id) {
        throw new Error('User has no Stripe ID')
      }

      const deletedCustomer = await stripe.customers.del(user.stripe_id)

      // Update the user model to remove the Stripe ID
      await user.update({ stripe_id: '' })

      return deletedCustomer
    }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) {
        throw new Error('Customer not found in Stripe')
      }

      throw error
    }
  }

  async function createOrGetStripeUser(user: UserModel, options: Stripe.CustomerCreateParams = {}): Promise<Stripe.Response<Stripe.Customer>> {
    if (!hasStripeId(user)) {
      return await createStripeCustomer(user, options)
    }

    try {
      const customer = await stripe.customers.retrieve(user.stripe_id!)
      if ((customer as Stripe.DeletedCustomer).deleted) {
        return await createStripeCustomerInternal(user, options, true)
      }

      return customer as Stripe.Response<Stripe.Customer>
    }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) {
        return await createStripeCustomerInternal(user, options, true)
      }

      throw error
    }
  }

  async function retrieveStripeUser(user: UserModel): Promise<Stripe.Response<Stripe.Customer> | undefined> {
    if (!hasStripeId(user)) {
      return undefined
    }

    try {
      const customer = await stripe.customers.retrieve(user.stripe_id!)

      if ((customer as Stripe.DeletedCustomer).deleted) {
        throw new Error('Customer was deleted in Stripe')
      }

      return customer as Stripe.Response<Stripe.Customer>
    }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) {
        throw new Error('Customer not found in Stripe')
      }

      throw error
    }
  }

  async function createOrUpdateStripeUser(user: UserModel, options: Stripe.CustomerCreateParams): Promise<Stripe.Response<Stripe.Customer>> {
    if (!hasStripeId(user)) {
      return await createStripeCustomer(user, options)
    }

    try {
      const customer = await stripe.customers.retrieve(user.stripe_id!)
      if ((customer as Stripe.DeletedCustomer).deleted) {
        return await createStripeCustomerInternal(user, options, true)
      }

      return await updateStripeCustomer(user, options)
    }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) {
        return await createStripeCustomerInternal(user, options, true)
      }

      throw error
    }
  }

  async function syncStripeCustomerDetails(user: UserModel, options: StripeCustomerOptions): Promise<Stripe.Response<Stripe.Customer>> {
    const address = stripeAddress(options)
    return await updateStripeCustomer(user, {
      name: stripeName(user),
      email: stripeEmail(user),
      ...(address ? { address } : {}),
      preferred_locales: stripePreferredLocales(),
      ...(options.metadata !== undefined ? { metadata: stripeMetadata(options.metadata) } : {}),
    })
  }

  function stripeName(user: UserModel): string {
    return user.name || ''
  }

  function stripeEmail(user: UserModel): string {
    return user.email || ''
  }

  return { stripeId, hasStripeId, createStripeCustomer, updateStripeCustomer, createOrGetStripeUser, createOrUpdateStripeUser, deleteStripeUser, retrieveStripeUser, syncStripeCustomerDetails }
})()
