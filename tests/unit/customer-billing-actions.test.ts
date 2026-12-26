import { expect, mock, test } from 'bun:test'
import cancel from '@stacksjs/defaults/app/Actions/Payment/CancelSubscriptionAction.ts'
import checkout from '@stacksjs/defaults/app/Actions/Payment/CreateCheckoutAction.ts'
import createIntent from '@stacksjs/defaults/app/Actions/Payment/CreatePaymentIntentAction.ts'
import create from '@stacksjs/defaults/app/Actions/Payment/CreateSubscriptionAction.ts'
import active from '@stacksjs/defaults/app/Actions/Payment/FetchActiveSubscriptionAction.ts'
import setDefault from '@stacksjs/defaults/app/Actions/Payment/SetDefaultPaymentAction.ts'
import storeCard from '@stacksjs/defaults/app/Actions/Payment/StorePaymentMethodAction.ts'
import record from '@stacksjs/defaults/app/Actions/Payment/StoreTransactionAction.ts'
import update from '@stacksjs/defaults/app/Actions/Payment/UpdateSubscriptionAction.ts'
import { BILLABLE_INSTANCE_METHODS } from '@stacksjs/orm'

function billingRequest(input: Record<string, unknown>, methods: Record<string, unknown>) {
  const billable = Object.fromEntries(BILLABLE_INSTANCE_METHODS.map(name => [name, () => {
    throw new Error(`Unexpected billing call to ${name}`)
  }]))
  return {
    get: (name: string) => input[name],
    user: async () => ({ id: 3, ...billable, ...methods }),
  } as never
}

test('period-end cancellation survives form submission and ambiguous timing never cancels a plan', async () => {
  const cancelSubscription = mock(async () => ({ id: 'sub_1' }))
  const submit = (atPeriodEnd: unknown) => cancel.handle(billingRequest({ providerId: 'sub_1', atPeriodEnd }, { cancelSubscription }))
  for (const flag of ['true', '1', 'on', true, 1]) {
    expect((await submit(flag) as Response).status).toBe(200)
    expect(cancelSubscription).toHaveBeenLastCalledWith('sub_1', { atPeriodEnd: true })
  }
  for (const flag of [false, 'false', '0', 0, undefined]) {
    expect((await submit(flag) as Response).status).toBe(200)
    expect(cancelSubscription).toHaveBeenLastCalledWith('sub_1', { atPeriodEnd: false })
  }
  for (const flag of [['true'], 'later', '', null])
    expect((await submit(flag) as Response).status).toBe(422)
  expect(cancelSubscription).toHaveBeenCalledTimes(10)
})

test('checkout rejects quantities that coerce to a different count', async () => {
  const send = mock(async () => ({ id: 'session' }))
  const submit = (quantity: unknown) => checkout.handle(billingRequest({
    price: 'stacks_pro_monthly', successUrl: 'https://example.test/done', quantity,
  }, { checkout: send }))
  expect((await submit('2') as Response).status).toBe(200)
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ lines: [{ price: 'stacks_pro_monthly', quantity: 2 }] }))
  for (const quantity of [null, true, [2], '0x10', '1e3', '9007199254740993'])
    expect((await submit(quantity) as Response).status).toBe(422)
  expect(send).toHaveBeenCalledTimes(1)
  expect((await submit(undefined) as Response).status).toBe(200)
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ lines: [{ price: 'stacks_pro_monthly', quantity: 1 }] }))
})

test('subscription creation and changes only accept the requested plan\'s own recurring price', async () => {
  for (const action of [create, update]) {
    const change = mock(async () => ({ id: 'sub_1' }))
    const submit = (plan: string, type: string) => action.handle(billingRequest({ plan, type }, { newSubscription: change, updateSubscription: change }))
    expect((await submit('pro', 'stacks_pro_monthly') as Response).status).toBe(200)
    expect(change).toHaveBeenCalledWith('pro', 'stacks_pro_monthly')
    expect((await submit('pro', 'stacks_hobby_monthly') as Response).status).toBe(422)
    expect((await submit('pro', 'unknown') as Response).status).toBe(422)
    expect((await submit('lifetime', 'stacks_pro_lifetime') as Response).status).toBe(422)
    expect(change).toHaveBeenCalledTimes(1)
  }
})

test('card setup only forwards a payment method ID and default selection also accepts safe local IDs', async () => {
  const addPaymentMethod = mock(async (id: string) => ({ id }))
  const setDefaultPaymentMethod = mock(async (id: string | number) => id)
  const methods = { addPaymentMethod, setDefaultPaymentMethod }
  for (const id of [' ', -2, '0', '1e2', '9007199254740993', 'seti_1', { id: 'pm_1' }]) {
    expect((await storeCard.handle(billingRequest({ setupIntent: id }, methods)) as Response).status).toBe(422)
    expect((await setDefault.handle(billingRequest({ paymentId: id }, methods)) as Response).status).toBe(422)
  }
  await storeCard.handle(billingRequest({ setupIntent: 'pm_1' }, methods))
  await setDefault.handle(billingRequest({ paymentId: '12' }, methods))
  await setDefault.handle(billingRequest({ paymentId: 'pm_1' }, methods))
  expect(addPaymentMethod.mock.calls).toEqual([['pm_1']])
  expect(setDefaultPaymentMethod.mock.calls).toEqual([[12], ['pm_1']])
})

test('transaction records require a real product ID and textual payment details', async () => {
  const storeTransaction = mock(async () => ({ id: 9 }))
  const submit = (patch: Record<string, unknown>) => record.handle(billingRequest({
    productId: '7', providerId: 'pi_abc', brand: 'visa', ...patch,
  }, { storeTransaction }))
  for (const patch of [{ productId: true }, { productId: '0x10' }, { brand: {} }, { providerId: ['pi_1'] }, { providerId: 'ch_' }, { description: [] }])
    expect((await submit(patch) as Response).status).toBe(422)
  expect((await submit({}) as Response).status).toBe(200)
  expect(storeTransaction).toHaveBeenCalledTimes(1)
})

test('an unconfirmed local transaction is never reported as recorded', async () => {
  const result = await record.handle(billingRequest({
    productId: 7, providerId: 'ch_1', brand: 'visa',
  }, { storeTransaction: async () => undefined }))
  expect((result as Response).status).toBe(500)
})

test('a stale active row cannot present a canceled provider subscription as active', async () => {
  const fetchPlan = async (status: string) => {
    const result = await active.handle(billingRequest({}, {
      activeSubscription: async () => ({
        subscription: { provider_status: 'active', provider_id: 'sub_1' },
        providerSubscription: { id: 'sub_1', status, cancelAtPeriodEnd: true },
      }),
    }))
    return (result as Response).json()
  }
  expect(await fetchPlan('canceled')).toBeNull()
  expect(await fetchPlan('active')).toMatchObject({ providerSubscription: { cancelAtPeriodEnd: true } })
})

test('a one-time payment is priced from the catalog its record is checked against', async () => {
  const globals = globalThis as unknown as { PaymentProduct?: unknown }
  const before = globals.PaymentProduct
  // The catalog of one-time payments, as the action finds it: a global model.
  globals.PaymentProduct = {
    find: (id: unknown) => id === 7 ? { get: (key: string) => key === 'unit_price' ? 5000 : undefined } : undefined,
  }
  const createPayment = mock(async () => ({ id: 'pi_1' }))
  try {
    expect((await createIntent.handle(billingRequest({ productId: '7' }, { createPayment })) as Response).status).toBe(200)
    expect(createPayment).toHaveBeenCalledWith(expect.objectContaining({ amount: 5000 }), expect.anything())
    await expect(createIntent.handle(billingRequest({ productId: '0x7' }, { createPayment }))).rejects.toThrow('Product not found')
  }
  finally {
    globals.PaymentProduct = before
  }
})
