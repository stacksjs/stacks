import type { WaitlistProduct } from '../../../types/defaults'
import { createCommerceResource } from '../commerce-resource'

const resource = createCommerceResource<WaitlistProduct>({
  endpoint: '/commerce/waitlist/products',
  storageKey: 'waitlist_products',
  singular: 'waitlist product',
  plural: 'waitlist products',
})

export function useWaitlistProducts() {
  return {
    waitlistProducts: resource.items,
    fetchWaitlistProducts: resource.fetchAll,
    createWaitlistProduct: resource.create,
    updateWaitlistProduct: resource.update,
    deleteWaitlistProduct: resource.remove,
  }
}
