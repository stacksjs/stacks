import { Action } from '@stacksjs/actions/runtime'
import { pages } from '@stacksjs/cms'
import { response } from '@stacksjs/router'
import { currentSiteId } from '@stacksjs/sites'
import { resolveIndexPagination } from '../Commerce/commerce-action'

export default new Action({
  name: 'Page Index',
  description: 'Page Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const { perPage, offset } = resolveIndexPagination(request)
    const siteId = currentSiteId()
    const results = await pages.fetchAll(perPage, offset, siteId === undefined ? {} : { siteId })

    return response.json(results)
  },
})
