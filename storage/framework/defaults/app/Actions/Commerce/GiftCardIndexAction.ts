import { Action } from '@stacksjs/actions/runtime'

import { giftCards } from '@stacksjs/commerce'

import { response } from '@stacksjs/router'
import { resolveIndexPagination } from './commerce-action'

export default new Action({
  name: 'GiftCard Index',
  description: 'GiftCard Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const { perPage, offset } = resolveIndexPagination(request)
    const results = await giftCards.fetchAll(perPage, offset)

    return response.json(results)
  },
})
