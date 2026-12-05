import { Action } from '@stacksjs/actions/runtime'

import { giftCards } from '@stacksjs/commerce'

import { response } from '@stacksjs/router'
import { sliceCommercePage } from './commerce-action'

export default new Action({
  name: 'GiftCard Index',
  description: 'GiftCard Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const results = await giftCards.fetchAll()

    return response.json(sliceCommercePage(request, results))
  },
})
