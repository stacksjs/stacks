import type { Reviews } from '../../../types/defaults'
import { createCommerceResource } from '../commerce-resource'

const resource = createCommerceResource<Reviews>({
  endpoint: '/commerce/products/reviews',
  storageKey: 'reviews',
  singular: 'review',
  plural: 'reviews',
})

export function useReviews() {
  return {
    reviews: resource.items,
    fetchReviews: resource.fetchAll,
    createReview: resource.create,
    updateReview: resource.update,
    deleteReview: resource.remove,
  }
}
