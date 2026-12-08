import { Action } from '@stacksjs/actions/runtime'
import { errors } from '@stacksjs/commerce'
import { response } from '@stacksjs/router'
import { dashboardOperationalError } from '../Dashboard/dashboard-response'

export default new Action({
  name: 'Error Unresolve',
  description: 'Unresolve (reopen) all errors in a group',
  method: 'PATCH',
  async handle(request: RequestInstance) {
    const type = request.string('type')
    const message = request.string('message')

    if (!type || !message) {
      return response.json({ error: 'Both type and message are required' }, 400)
    }

    try {
      const success = await errors.unresolveGroup(type, message)

      if (!success) {
        return response.json({ error: 'Failed to unresolve errors' }, 500)
      }

      return response.json({ data: { success: true, message: 'Errors unresolved successfully' } })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Errors could not be reopened.', 'ErrorUnresolveAction')
    }
  },
})
