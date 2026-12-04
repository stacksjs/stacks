import { Action } from '@stacksjs/actions/runtime'
import { getTwoFactorState, remainingTwoFactorRecoveryCodes } from '@stacksjs/auth'
import { response } from '@stacksjs/router'

/**
 * Whether the signed-in account has two-factor authentication on, and how many
 * recovery codes it has left, for a security settings page. Never the codes
 * themselves: those are shown once, when they are made.
 */
export default new Action({
  name: 'TwoFactorStatusAction',
  description: 'Report whether two-factor authentication is on and how many recovery codes remain',
  method: 'GET',

  async handle(request: RequestInstance) {
    const user = await request.user()
    if (!user)
      return response.unauthorized('Unauthorized')
    const userId = Number(user.id)
    const { enabled } = await getTwoFactorState(userId)
    return response.json({
      enabled,
      recovery_codes_remaining: enabled ? await remainingTwoFactorRecoveryCodes(userId) : 0,
    }, { headers: { 'Cache-Control': 'private, no-store' } })
  },
})
