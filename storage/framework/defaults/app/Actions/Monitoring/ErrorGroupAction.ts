import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { dashboardOperationalError } from '../Dashboard/dashboard-response'
import { errorGroupKey } from './error-group'
import { readErrorsByGroup } from './error-provider'

export default new Action({
  name: 'Error Group',
  description: 'Fetch paginated errors in a specific group (by type and message)',
  method: 'GET',
  async handle(request: RequestInstance) {
    const group = errorGroupKey(request)
    if (group instanceof Response)
      return group
    const { type, message } = group

    const rawPage = Number(request.get('page') ?? 1)
    const rawPerPage = Number(request.get('per_page') ?? 100)
    const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1
    const perPage = Number.isInteger(rawPerPage) && rawPerPage >= 1 ? Math.min(rawPerPage, 100) : 100

    try {
      return response.json(await readErrorsByGroup(type, message, { page, perPage }))
    }
    catch (error) {
      return dashboardOperationalError(error, 'Error group could not be loaded.', 'ErrorGroupAction')
    }
  },
})
