import { Action } from '@stacksjs/actions/runtime'
import { config } from '@stacksjs/config'
import { log } from '@stacksjs/logging'
import { job } from '@stacksjs/queue'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation/runtime'

export default new Action({
  name: 'MagicLinkSendAction',
  description: 'Email a passwordless sign-in link',
  method: 'POST',

  validations: {
    email: {
      rule: schema.string().email().required(),
      message: 'Email must be a valid email address.',
    },
  },

  async handle(request: RequestInstance) {
    if (!config.auth.magicLink?.enabled)
      return response.notFound('Magic-link sign-in is not enabled')

    const email = String(request.get('email'))
    const redirectTo = request.get('redirect_to') as string | undefined

    // Every address is queued, whether or not an account has it. Looking the
    // account up and sending the email here made the answer for a real one
    // slower by a round trip to the mail server, which told the two apart.
    try {
      await job('SendMagicLinkJob', { email, redirectTo }).onQueue('emails').dispatch()
    }
    catch (error) {
      // The `sync` queue sends within this request, so a failure can mean the
      // account exists. The log says so; the answer does not.
      log.error('[magic-link] failed to dispatch the sign-in email', error)
    }

    return response.json({
      message: 'If an account exists for that address, a sign-in link is on its way.',
    }, { status: 202 })
  },
})
