import type { Orders } from '../../types/defaults'
import { createCommerceResource } from './commerce-resource'

const resource = createCommerceResource<Orders>({
  endpoint: '/commerce/orders',
  storageKey: 'orders',
  singular: 'order',
  plural: 'orders',
})

export function useOrders() {
  return {
    orders: resource.items,
    fetchOrders: resource.fetchAll,
    createOrder: resource.create,
    updateOrder: resource.update,
    deleteOrder: resource.remove,
  }
}
