import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { dashboardOperationalError } from '../Dashboard/dashboard-response'
import { readErrorById } from './error-provider'

export default new Action({
  name: 'Error Show',
  description: 'Fetch a single error by ID',
  method: 'GET',
  async handle(request: RequestInstance) {
    const rawId = String(request.getParam('id') ?? '').trim()
    if (!rawId || !/^[A-Za-z0-9_:-]{1,128}$/.test(rawId))
      return response.json({ error: 'A valid error id is required' }, 422)

    const id = /^\d+$/.test(rawId) ? Number(rawId) : rawId
    try {
      const result = await readErrorById(id)

      if (!result.data) {
        return response.json({ error: 'Error not found' }, 404)
      }

      return response.json(result)
    }
    catch (error) {
      return dashboardOperationalError(error, 'Error record could not be loaded.', 'ErrorShowAction')
    }
  },
})
