import { expect, mock, test } from 'bun:test'
import checkout from '@stacksjs/defaults/app/Actions/Payment/CreateCheckoutAction.ts'
import create from '@stacksjs/defaults/app/Actions/Payment/CreateSubscriptionAction.ts'
import update from '@stacksjs/defaults/app/Actions/Payment/UpdateSubscriptionAction.ts'

import cancel from '@stacksjs/defaults/app/Actions/Payment/CancelSubscriptionAction.ts'
import { BILLABLE_INSTANCE_METHODS } from '@stacksjs/orm'

function billingRequest(input: Record<string, unknown>, methods: Record<string, unknown>) {
  const billable = Object.fromEntries(BILLABLE_INSTANCE_METHODS.map(name => [name, () => {
    throw new Error(`Unexpected billing call to ${name}`)
  }]))
  return {
    get: (name: string) => input[name],
    getParam: (name: string) => input[name],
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
  for (const quantity of [true, [2], '0x10', '1e3', '9007199254740993'])
    expect((await submit(quantity) as Response).status).toBe(422)
  expect(send).toHaveBeenCalledTimes(1)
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
