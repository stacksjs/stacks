import { Action } from '@stacksjs/actions/runtime'
import { validateDashboardSetupToken } from '@stacksjs/auth/dashboard-setup'
import { passwordPolicy } from '@stacksjs/auth/password-policy'

export default new Action({
  name: 'ValidateDashboardSetupAction',
  description: 'Check a first-administrator setup link without using it',
  method: 'POST',
  async handle(request: RequestInstance) {
    await validateDashboardSetupToken(request.get('token'))
    return Response.json({ minimumLength: passwordPolicy().minLength }, { headers: { 'Cache-Control': 'private, no-store' } })
  },
})
