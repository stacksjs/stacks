import { Action } from '@stacksjs/actions/runtime'
import { pages } from '@stacksjs/cms'
import { response } from '@stacksjs/router'
import { currentSiteId } from '@stacksjs/sites'

export default new Action({
  name: 'Page Destroy',
  description: 'Page Destroy ORM Action',
  method: 'DELETE',
  async handle(request: RequestInstance) {
    const id = Number(request.getParam('id'))
    if (!Number.isSafeInteger(id) || id <= 0)
      return response.json({ error: 'Invalid page ID' }, 400)

    const siteId = currentSiteId()
    if (siteId !== undefined) {
      const existing = await pages.fetchById(id)
      if (!existing || (existing as { site_id?: number | null }).site_id !== siteId)
        return response.json({ error: 'Page not found' }, 404)
    }

    await pages.destroy(id)

    return response.json({ message: 'Page deleted!' })
  },
})
