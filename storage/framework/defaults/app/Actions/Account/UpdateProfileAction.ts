import { Action } from '@stacksjs/actions/runtime'
import { displayNameMessage, displayNameProblem, normalizeDisplayName } from '@stacksjs/auth'
import { db } from '@stacksjs/database/runtime'
import { logActivity } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { accountHolder } from './account-request'

/**
 * `PATCH /me` `{ name }`: the account holder's display name, under the same
 * rule as registration. The email address changes through `POST /me/email`,
 * which proves the new address first.
 */
export default new Action({
  name: 'UpdateProfileAction',
  description: 'Change the signed-in user\'s name',
  method: 'PATCH',

  async handle(request: RequestInstance) {
    const user = await accountHolder(request, 'change the profile')
    if (user instanceof Response)
      return user
    const problem = displayNameProblem(request.get('name'))
    if (problem)
      return response.json({ message: displayNameMessage(problem), errors: { name: [displayNameMessage(problem)] } }, { status: 422 })
    const name = normalizeDisplayName(request.get('name'))
    await db.updateTable('users').set({ name, updated_at: new Date().toISOString().slice(0, 19).replace('T', ' ') } as never).where('id', '=', user.id).execute()
    if (name !== user.name)
      await logActivity({ type: 'account.profile_updated', description: 'Changed their name', subject: { type: 'User', id: user.id } })
    return response.json({ id: user.id, name, email: user.email })
  },
})
