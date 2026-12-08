import type { Products } from '../../../types/defaults'
import { createCommerceResource } from '../commerce-resource'

const resource = createCommerceResource<Products>({
  endpoint: '/commerce/products',
  storageKey: 'products',
  singular: 'product',
  plural: 'products',
})

export function useProducts() {
  return {
    products: resource.items,
    fetchProducts: resource.fetchAll,
    createProduct: resource.create,
    updateProduct: resource.update,
    deleteProduct: resource.remove,
  }
}
