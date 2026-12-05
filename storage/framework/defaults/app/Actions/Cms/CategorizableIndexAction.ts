import { Action } from '@stacksjs/actions/runtime'
import { categorizable } from '@stacksjs/cms'
import { response } from '@stacksjs/router'
import { sliceCommercePage } from '../Commerce/commerce-action'

export default new Action({
  name: 'Category Index',
  description: 'Category Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const results = await categorizable.fetchAll()

    return response.json(sliceCommercePage(request, results))
  },
})
