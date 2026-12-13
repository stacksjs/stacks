import { Action } from '@stacksjs/actions/runtime'
import { generateTwoFactorSetup, stashPendingTwoFactorSecret } from '@stacksjs/auth'
import { config } from '@stacksjs/config'
import { response } from '@stacksjs/router'
import { hasFullAccountAccess } from './token-request'

export default new Action({
  name: 'GenerateTwoFactorSecretAction',
  description: 'Generate a new TOTP secret, otpauth URI and scannable QR code for the authenticated user',
  method: 'POST',
  async handle(request: RequestInstance) {
    const user = await request.user()
    if (!user)
      return response.unauthorized('Unauthorized')
    if (!await hasFullAccountAccess(request))
      return response.forbidden('A scoped token cannot configure two-factor authentication.')

    const appName = config.app?.name || 'Stacks'

    // `qr` is an SVG string of `uri`, rendered by @stacksjs/auth so an app that
    // overrides this action still gets one. `qrDataUri` encodes it as a base64
    // `data:image/svg+xml;base64,...` URI safe for `<img :src>` bindings.
    const { secret, uri, qr, qrDataUri } = generateTwoFactorSetup(user.email ?? '', appName)

    // Not persisted to users.two_factor_secret until EnableTwoFactorAction
    // verifies a code produced from it — but stashed server-side now so
    // that step never has to trust a client-supplied secret. See
    // two-factor.ts's doc comment for why.
    await stashPendingTwoFactorSecret(user.id as number, secret)

    return response.json({ secret, uri, qr, qrDataUri }, {
      headers: { 'Cache-Control': 'private, no-store', 'Pragma': 'no-cache' },
    })
  },
})
