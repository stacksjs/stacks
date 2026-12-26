import { sendMagicLink } from '@stacksjs/auth'
import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'

interface MagicLinkPayload {
  email: string
  redirectTo?: string
}

/**
 * Looks the address up, issues the sign-in link and emails it. The payload
 * names no account and carries no link, so nothing in the jobs table signs
 * anybody in.
 */
export default new Job({
  name: 'SendMagicLink',
  description: 'Emails a passwordless sign-in link',
  queue: 'emails',
  tries: 3,
  backoff: [10, 30, 60],

  async handle(payload: MagicLinkPayload) {
    if (!payload?.email) {
      log.error('[SendMagicLink] Email is required in job payload')
      throw new Error('Email is required to send a sign-in link')
    }

    await sendMagicLink(payload.email, { redirectTo: payload.redirectTo })
  },
})
