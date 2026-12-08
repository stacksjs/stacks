import type { Categories } from '../../../types/defaults'
import { createCommerceResource } from '../commerce-resource'

const resource = createCommerceResource<Categories>({
  endpoint: '/commerce/product-categories',
  storageKey: 'categories',
  singular: 'category',
  plural: 'categories',
})

export function useCategories() {
  return {
    categories: resource.items,
    fetchCategories: resource.fetchAll,
    createCategory: resource.create,
    updateCategory: resource.update,
    deleteCategory: resource.remove,
  }
}
