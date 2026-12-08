import type { Manufacturers } from '../../../types/defaults'
import { createCommerceResource } from '../commerce-resource'

const resource = createCommerceResource<Manufacturers>({
  endpoint: '/commerce/product-manufacturers',
  storageKey: 'manufacturers',
  singular: 'manufacturer',
  plural: 'manufacturers',
})

export function useManufacturers() {
  return {
    manufacturers: resource.items,
    fetchManufacturers: resource.fetchAll,
    createManufacturer: resource.create,
    updateManufacturer: resource.update,
    deleteManufacturer: resource.remove,
  }
}
