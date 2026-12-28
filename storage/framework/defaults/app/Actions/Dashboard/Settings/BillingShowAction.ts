import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { log } from '@stacksjs/logging'
import { PaymentTransaction, User } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { forBrowser } from '../../Payment/payment-response'

interface SettledBillingRead {
  label: string
  result: PromiseSettledResult<unknown>
}

const SENSITIVE_BILLING_ERROR = /(?:sk_(?:live|test)_|rk_(?:live|test)_|whsec_|bearer\s+|select\s+.+\s+from\s+|\/Users\/|\/home\/|\/var\/|ECONNREFUSED|ETIMEDOUT|at\s+\S+:\d+:\d+)/i

export function billingReadFailures(reads: SettledBillingRead[]): string[] {
  return reads
    .filter((read): read is SettledBillingRead & { result: PromiseRejectedResult } => read.result.status === 'rejected')
    .map((read) => {
      const reason = read.result.reason
      const raw = reason instanceof Error ? reason.message : String(reason || '')
      if (raw && SENSITIVE_BILLING_ERROR.test(raw)) {
        log.error(`[dashboard/billing] ${read.label} provider read failed`, reason)
        return `${read.label}: Provider unavailable`
      }
      const detail = raw.trim().slice(0, 180)
      return detail ? `${read.label}: ${detail}` : read.label
    })
}

type BillingTransactionKey = 'id' | 'uuid' | 'name' | 'description' | 'amount' | 'type' | 'provider_id' | 'payment_method_id'

export function serializeBillingTransaction(transaction: { get: (key: BillingTransactionKey) => unknown }): Record<string, unknown> {
  return {
    id: transaction.get('id'),
    uuid: transaction.get('uuid'),
    name: transaction.get('name'),
    description: transaction.get('description'),
    amount: transaction.get('amount'),
    type: transaction.get('type'),
    provider_id: transaction.get('provider_id'),
    payment_method_id: transaction.get('payment_method_id'),
  }
}

export async function settleBillableRead(user: object | null | undefined, methodName: string): Promise<PromiseSettledResult<unknown>> {
  const method = user ? (user as Record<string, unknown>)[methodName] : undefined
  if (typeof method !== 'function') {
    return {
      status: 'rejected',
      reason: new Error('Enable the billable trait on app/Models/User.ts to use provider billing.'),
    }
  }

  try {
    return { status: 'fulfilled', value: await method.call(user) }
  }
  catch (reason) {
    return { status: 'rejected', reason }
  }
}

/**
 * One authenticated read for the Billing settings screen.
 *
 * The dashboard server only delegates `/api/*` routes to the Stacks router.
 * Keeping the aggregation here makes `buddy dev --dashboard` self-contained
 * and prevents the browser from depending on a separately running API port.
 */
export default new Action({
  name: 'BillingShowAction',
  description: 'Returns the authenticated user billing overview for the dashboard.',
  method: 'GET',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const authenticatedUser = await request.user()
    if (!authenticatedUser)
      return response.unauthorized('Authentication required')

    const user = await User.find(authenticatedUser.id)
    if (!user)
      return response.unauthorized('Authentication required')

    const [subscription, paymentMethods, defaultPaymentMethod, transactions] = await Promise.all([
      settleBillableRead(user, 'activeSubscription'),
      settleBillableRead(user, 'paymentMethods'),
      settleBillableRead(user, 'defaultPaymentMethod'),
      PaymentTransaction.where('user_id', Number(authenticatedUser.id)).orderByDesc('id').limit(200).get(),
    ])

    const providerReads: SettledBillingRead[] = [
      { label: 'Active plan', result: subscription },
      { label: 'Payment methods', result: paymentMethods },
      { label: 'Default payment method', result: defaultPaymentMethod },
    ]

    // The provider's own objects stay on the server; the page reads the
    // provider-neutral fields beside them.
    const active = subscription.status === 'fulfilled' ? subscription.value as { subscription?: unknown, providerSubscription?: unknown } | undefined : undefined
    return response.json({
      subscription: active ? { subscription: active.subscription, providerSubscription: forBrowser(active.providerSubscription) } : null,
      paymentMethods: paymentMethods.status === 'fulfilled' ? forBrowser(paymentMethods.value as unknown[]) : [],
      defaultPaymentMethod: defaultPaymentMethod.status === 'fulfilled' ? forBrowser(defaultPaymentMethod.value) : null,
      transactions: transactions.map(serializeBillingTransaction),
      unavailable: billingReadFailures(providerReads),
    }, {
      headers: { 'Cache-Control': 'private, no-store' },
    })
  },
})
