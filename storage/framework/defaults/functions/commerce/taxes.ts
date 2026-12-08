import type { TaxRates } from '../../types/defaults'
import { createCommerceResource } from './commerce-resource'

const resource = createCommerceResource<TaxRates>({
  endpoint: '/commerce/tax-rates',
  storageKey: 'taxRates',
  singular: 'tax rate',
  plural: 'tax rates',
})

export function useTaxRates() {
  return {
    taxRates: resource.items,
    fetchTaxRates: resource.fetchAll,
    createTaxRate: resource.create,
    updateTaxRate: resource.update,
    deleteTaxRate: resource.remove,
  }
}
