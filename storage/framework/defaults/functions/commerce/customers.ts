import type { Customers } from '../../types/defaults'
import { createCommerceResource } from './commerce-resource'

const resource = createCommerceResource<Customers, Omit<Customers, 'id'>>({
  endpoint: '/commerce/customers',
  storageKey: 'customers',
  singular: 'customer',
  plural: 'customers',
})

export function useCustomers() {
  return {
    customers: resource.items,
    fetchCustomers: resource.fetchAll,
    createCustomer: resource.create,
    updateCustomer: resource.update,
    deleteCustomer: resource.remove,
  }
}
