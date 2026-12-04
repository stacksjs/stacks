import { passwordResets } from '@stacksjs/auth'
import { log } from '@stacksjs/logging'
import { Job } from '@stacksjs/queue'

interface PasswordResetPayload {
  email: string
}

export default new Job({
  name: 'SendPasswordResetEmail',
  description: 'Sends a password reset email to the user',
  queue: 'emails',
  tries: 3,
  backoff: [10, 30, 60], // Retry after 10s, 30s, 60s

  async handle(payload: PasswordResetPayload) {
    const email = payload?.email

    if (!email) {
      log.error('[SendPasswordResetEmail] Email is required in job payload')
      throw new Error('Email is required to send password reset')
    }

    try {
      const resetInstance = passwordResets(email)
      await resetInstance.sendEmail()
      log.debug('[SendPasswordResetEmail] Password reset email dispatched')
    }
    catch (error) {
      log.error('[SendPasswordResetEmail] Failed to send password reset email:', error)
      throw error // Re-throw to trigger retry
    }
  },
})
