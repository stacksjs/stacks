import { Action } from '@stacksjs/actions/runtime'
import { browserSessions } from '@stacksjs/auth'
import { response } from '@stacksjs/router'
import { accountHolder, requestCredential } from './account-request'

/**
 * `GET /me/sessions`: where the account is signed in (device, address, when
 * last seen), newest first, with `current` on this browser. Identifiers can be
 * revoked but never replayed as a credential.
 */
export default new Action({
  name: 'ListSessionsAction',
  description: 'List the signed-in user\'s sessions',
  method: 'GET',

  async handle(request: RequestInstance) {
    const user = await accountHolder(request, 'list sessions')
    if (user instanceof Response)
      return user
    const result = response.json({ data: await browserSessions(user.id, requestCredential(request)) })
    result.headers.set('Cache-Control', 'private, no-store')
    return result
  },
})
