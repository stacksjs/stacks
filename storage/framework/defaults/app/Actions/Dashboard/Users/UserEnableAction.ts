import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { DisabledAtMissingError, enableUser } from '@stacksjs/auth'
import { response } from '@stacksjs/router'
import { safeGet } from '../../../../resources/functions/dashboard/data'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { parseRowId, resolveWritableModel } from '../Models/model-write'

/**
 * "Enable account" on a disabled user (stacksjs/stacks#3605): the account can
 * sign in again. What disabling revoked stays revoked, so its holder signs in
 * afresh and is given new API keys if they still need any. Recorded as a
 * security event.
 *
 * The User model lists it under `dashboard.actions`, for disabled accounts
 * only.
 */
export default new Action({
  name: 'Dashboard User Enable',
  description: 'Enables a disabled user account, so it can sign in again.',
  method: 'POST',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const resolved = await resolveWritableModel('user')
    if ('error' in resolved)
      return response.json({ message: resolved.error }, resolved.status)
    const id = parseRowId(request.getParam('id'))
    const user = id === null ? null : await resolved.Model.find(id)
    if (!user || id === null)
      return response.json({ message: 'This user was not found.' }, 404)

    const email = String(safeGet(user, 'email', '') ?? '')
    let result: Awaited<ReturnType<typeof enableUser>>
    try {
      result = await enableUser(id)
    }
    catch (error) {
      if (error instanceof DisabledAtMissingError)
        return response.json({ message: error.message }, 409)
      return dashboardOperationalError(error, 'The account could not be enabled. Nothing was changed; try again.', 'UserEnableAction.enable')
    }
    if (!result)
      return response.json({ message: 'This user was not found.' }, 404)
    if (!result.changed)
      return { message: `${email} is not disabled.` }
    return { message: `${email} can sign in again.` }
  },
})
