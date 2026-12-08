import type { Payments } from '../../types/defaults'
import { createCommerceResource } from './commerce-resource'

const resource = createCommerceResource<Payments>({
  endpoint: '/commerce/payments',
  storageKey: 'payments',
  singular: 'payment',
  plural: 'payments',
})

export function usePayments() {
  return {
    payments: resource.items,
    fetchPayments: resource.fetchAll,
    createPayment: resource.create,
    updatePayment: resource.update,
    deletePayment: resource.remove,
  }
}
