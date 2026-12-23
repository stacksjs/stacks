import { Action } from '@stacksjs/actions/runtime'

import { coupons } from '@stacksjs/commerce'

import { response } from '@stacksjs/router'
import { resolveIndexPagination } from './commerce-action'

export default new Action({
  name: 'Coupon Index',
  description: 'Coupon Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const { perPage, offset } = resolveIndexPagination(request)
    const results = await coupons.fetchAll(perPage, offset)

    return response.json(results)
  },
})
