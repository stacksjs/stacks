import { Action } from '@stacksjs/actions/runtime'
import { products } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { sliceCommercePage } from '../commerce-action'

export default new Action({
  name: 'Manufacturer Index',
  description: 'Manufacturer Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const results = await products.manufacturers.fetchWithProductCount()

    return response.json(sliceCommercePage(request, results))
  },
})
