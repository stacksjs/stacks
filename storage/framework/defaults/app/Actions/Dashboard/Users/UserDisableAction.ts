import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { DisabledAtMissingError, disableUser } from '@stacksjs/auth'
import { response } from '@stacksjs/router'
import { safeGet } from '../../../../resources/functions/dashboard/data'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { parseRowId, resolveWritableModel } from '../Models/model-write'

/**
 * "Disable account" on a user (stacksjs/stacks#3605): what an operator does
 * when someone leaves. The account cannot sign in by any path until it is
 * enabled again, and its sessions, tokens and API keys are revoked in the
 * same transaction. Nothing is deleted: the account and its history stay,
 * and the change is recorded as a security event.
 *
 * The User model lists it under `dashboard.actions`, for accounts that are
 * not disabled. Never for the operator's own account: they would be signed
 * out of the page they pressed it on, and an app with one administrator
 * would be left with none.
 */
export default new Action({
  name: 'Dashboard User Disable',
  description: 'Disables a user account: it cannot sign in, and its sessions, tokens and API keys are revoked.',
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

    const operator = await request.user()
    if (operator && String(operator.id) === String(id))
      return response.json({ message: 'This is the account you are signed in with. Ask another administrator to disable it.' }, 409)

    const email = String(safeGet(user, 'email', '') ?? '')
    let result: Awaited<ReturnType<typeof disableUser>>
    try {
      result = await disableUser(id)
    }
    catch (error) {
      if (error instanceof DisabledAtMissingError)
        return response.json({ message: error.message }, 409)
      return dashboardOperationalError(error, 'The account could not be disabled. Nothing was changed; try again.', 'UserDisableAction.disable')
    }
    if (!result)
      return response.json({ message: 'This user was not found.' }, 404)
    if (!result.changed)
      return { message: `${email} was already disabled.` }

    const keys = result.revokedApiKeys === 0 ? '' : result.revokedApiKeys === 1 ? ' 1 API key was revoked.' : ` ${result.revokedApiKeys} API keys were revoked.`
    return { message: `${email} is disabled and signed out everywhere.${keys}` }
  },
})
