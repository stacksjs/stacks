import type { Coupons, NewCoupon } from '../../types/defaults'
import { createCommerceResource } from './commerce-resource'

const resource = createCommerceResource<Coupons, Omit<Coupons, 'id'>>({
  endpoint: '/commerce/coupons',
  storageKey: 'coupons',
  singular: 'coupon',
  plural: 'coupons',
})

export function useCoupons() {
  return {
    coupons: resource.items,
    fetchCoupons: resource.fetchAll,
    createCoupon: resource.create,
    updateCoupon: (id: number, coupon: NewCoupon) => resource.updateById(id, coupon),
    deleteCoupon: resource.remove,
  }
}
