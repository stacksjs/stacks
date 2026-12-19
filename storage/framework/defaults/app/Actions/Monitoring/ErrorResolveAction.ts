import { Action } from '@stacksjs/actions/runtime'
import { errors } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { dashboardOperationalError } from '../Dashboard/dashboard-response'
import { writableErrorGroup } from './error-group'

export default new Action({
  name: 'Error Resolve',
  description: 'Resolve all errors in a group',
  method: 'PATCH',
  async handle(request: RequestInstance) {
    try {
      const group = await writableErrorGroup(request)
      if (group instanceof Response)
        return group
      const { type, message } = group
      const success = await errors.resolveGroup(type, message)

      if (!success) {
        return response.json({ error: 'Failed to resolve errors' }, 500)
      }

      return response.json({ data: { success: true, message: 'Errors resolved successfully' } })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Errors could not be resolved.', 'ErrorResolveAction')
    }
  },
})
