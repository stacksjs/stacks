import type { WaitlistRestaurant } from '../../../types/defaults'
import { createCommerceResource } from '../commerce-resource'

const resource = createCommerceResource<WaitlistRestaurant>({
  endpoint: '/commerce/waitlist/restaurants',
  storageKey: 'waitlist_restaurants',
  singular: 'waitlist restaurant',
  plural: 'waitlist restaurants',
})

export function useWaitlistRestaurants() {
  return {
    waitlistRestaurants: resource.items,
    fetchWaitlistRestaurants: resource.fetchAll,
    createWaitlistRestaurant: resource.create,
    updateWaitlistRestaurant: resource.update,
    deleteWaitlistRestaurant: resource.remove,
  }
}
