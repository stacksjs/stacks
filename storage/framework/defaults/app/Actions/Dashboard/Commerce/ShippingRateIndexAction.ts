import { Action } from '@stacksjs/actions/runtime'
import { ShippingMethod, ShippingRate, ShippingZone } from '@stacksjs/orm'
import { dashboardOperationalError } from '../dashboard-response'
import {
  indexShippingRateMethods,
  indexShippingRateZones,
  normalizeShippingRateRecord,
} from './shipping-rate-records'

export default new Action({
  name: 'Dashboard Shipping Rates',
  description: 'Returns validated shipping rates with their method and zone relationships.',
  method: 'GET',
  apiResponse: true,

  async handle() {
    try {
      // Read whole: store configuration, which the page searches in full. The
      // first 500 left the rest unlisted and unsearchable (stacksjs/stacks#3218).
      const rates = await ShippingRate.orderBy('weight_from', 'asc').limit(1000).get()
      const methodIds = [...new Set(rates.map(rate => rate.get('shipping_method_id')).filter(Boolean))]
      const zoneIds = [...new Set(rates.map(rate => rate.get('shipping_zone_id')).filter(Boolean))]
      const loadChunked = async <T>(Model: { whereIn: (col: 'id', ids: number[]) => { get: () => Promise<T[]> | T[] } }, ids: unknown[]): Promise<T[]> => {
        const numericIds = ids.map(Number).filter(Number.isFinite)
        const out: T[] = []
        for (let i = 0; i < numericIds.length; i += 500)
          out.push(...await Model.whereIn('id', numericIds.slice(i, i + 500)).get())
        return out
      }
      const [methods, zones] = await Promise.all([
        loadChunked(ShippingMethod, methodIds),
        loadChunked(ShippingZone, zoneIds),
      ])
      const methodsById = indexShippingRateMethods(methods)
      const zonesById = indexShippingRateZones(zones)
      return rates.map(rate => normalizeShippingRateRecord(rate, methodsById, zonesById))
    }
    catch (error) {
      return dashboardOperationalError(error, 'Shipping rate records could not be read.', 'ShippingRateIndexAction')
    }
  },
})
