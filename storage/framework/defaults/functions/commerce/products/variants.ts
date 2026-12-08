import type { ProductVariants } from '../../../types/defaults'
import { createCommerceResource } from '../commerce-resource'

const resource = createCommerceResource<ProductVariants>({
  endpoint: '/commerce/products/variants',
  storageKey: 'variants',
  singular: 'variant',
  plural: 'variants',
})

export function useVariants() {
  return {
    variants: resource.items,
    fetchVariants: resource.fetchAll,
    createVariant: resource.create,
    updateVariant: resource.update,
    deleteVariant: resource.remove,
  }
}
