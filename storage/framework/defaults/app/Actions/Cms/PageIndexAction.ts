import { Action } from '@stacksjs/actions/runtime'
import { pages } from '@stacksjs/cms'
import { response } from '@stacksjs/router'
import { currentSiteId } from '@stacksjs/sites'

export default new Action({
  name: 'Page Index',
  description: 'Page Index ORM Action',
  method: 'GET',
  async handle() {
    const siteId = currentSiteId()
    const results = await pages.fetchAll()
    const scoped = siteId !== undefined
      ? results.filter(page => (page as { site_id?: number | null }).site_id === siteId)
      : results

    return response.json(scoped)
  },
})
