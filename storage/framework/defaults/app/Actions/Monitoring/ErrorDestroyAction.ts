import { Action } from '@stacksjs/actions/runtime'
import { errors } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { dashboardOperationalError } from '../Dashboard/dashboard-response'
import { writableErrorGroup } from './error-group'

export default new Action({
  name: 'Error Destroy',
  description: 'Delete all errors in a group',
  method: 'DELETE',
  async handle(request: RequestInstance) {
    try {
      const group = await writableErrorGroup(request)
      if (group instanceof Response)
        return group
      const { type, message } = group
      const success = await errors.destroyGroup(type, message)

      if (!success) {
        return response.json({ error: 'Failed to delete errors' }, 500)
      }

      return response.json({ data: { success: true, message: 'Errors deleted successfully' } })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Errors could not be deleted.', 'ErrorDestroyAction')
    }
  },
})
