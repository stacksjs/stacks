import type { Units } from '../../../types/defaults'
import { createCommerceResource } from '../commerce-resource'

const resource = createCommerceResource<Units>({
  endpoint: '/commerce/products/units',
  storageKey: 'units',
  singular: 'unit',
  plural: 'units',
})

export function useUnits() {
  return {
    units: resource.items,
    fetchUnits: resource.fetchAll,
    createUnit: resource.create,
    updateUnit: resource.update,
    deleteUnit: resource.remove,
  }
}
