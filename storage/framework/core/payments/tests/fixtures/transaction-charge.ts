import assert from 'node:assert/strict'
import { overridesReady, services } from '@stacksjs/config'
import { db } from '@stacksjs/database/runtime'
import { manageTransaction } from '../../src/billable/transaction'
import { stripe } from '../../src/drivers/stripe'

await overridesReady
services.stripe = { ...services.stripe, secretKey: 'sk_test_transaction_charge' }

await db.unsafe('CREATE TABLE payment_products (id INTEGER PRIMARY KEY, name TEXT, unit_price INTEGER)').execute()
await db.unsafe('CREATE TABLE payment_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, description TEXT, amount INTEGER, brand TEXT, type TEXT, provider_id TEXT UNIQUE, user_id INTEGER)').execute()
await db.insertInto('payment_products').values({ id: 1, name: 'Lifetime', unit_price: 5000 } as never).execute()

// Stripe as it answers: the charge only when the caller asks for it expanded.
let charge: Record<string, unknown> = {}
;(stripe.paymentIntents as any).retrieve = async (id: string, params?: { expand?: string[] }) => ({
  id, status: 'succeeded', customer: 'cus_1', currency: 'usd', amount: 5000, amount_received: 5000,
  latest_charge: params?.expand?.includes('latest_charge') ? charge : charge.id,
})
const user = { id: 7, stripe_id: 'cus_1' } as any
const store = (id: string) => manageTransaction.store(user, 1, { provider_id: id, brand: 'visa' })

charge = { id: 'ch_refunded', refunded: true, amount_refunded: 5000, captured: true }
await assert.rejects(store('pi_refunded'), /has been refunded/)
charge = { id: 'ch_partial', refunded: false, amount_refunded: 100, captured: true }
await assert.rejects(store('pi_partial'), /has been refunded/)
charge = { id: 'ch_ok', refunded: false, amount_refunded: 0, captured: true }
assert.equal((await store('pi_ok'))?.provider_id, 'pi_ok')
await assert.rejects(store('pi_ok'), /already exists/)
assert.equal((await db.selectFrom('payment_transactions').selectAll().execute()).length, 1)

process.stdout.write('transaction charge OK\n')
