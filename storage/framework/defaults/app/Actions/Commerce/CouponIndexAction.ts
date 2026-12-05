import { Action } from '@stacksjs/actions/runtime'

import { coupons } from '@stacksjs/commerce'

import { response } from '@stacksjs/router'
import { sliceCommercePage } from './commerce-action'

export default new Action({
  name: 'Coupon Index',
  description: 'Coupon Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const results = await coupons.fetchAll()

    return response.json(sliceCommercePage(request, results))
  },
})
