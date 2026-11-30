import { Action } from '@stacksjs/actions/runtime'
import { normalizeAuthEmail, passwordResets, RateLimiter } from '@stacksjs/auth'
import { response } from '@stacksjs/router'

export default new Action({
  name: 'VerifyResetTokenAction',
  description: 'Verify Password Reset Token',
  method: 'POST',
  async handle(request) {
    const token = request.get('token')
    const email = request.get('email')

    // Validate required fields
    if (!token || !email) {
      return response.error('Token and email are required', 422)
    }

    // Share the per-email rate limiter with PasswordResetAction so an attacker
    // cannot probe token validity or exhaust bcrypt CPU across rotating IPs.
    const normalizedEmail = normalizeAuthEmail(String(email))
    const rateLimitKey = `password_reset_attempt:${normalizedEmail}`
    if (await RateLimiter.isRateLimited(rateLimitKey)) {
      return response.error('Too many password reset attempts. Please try again later.', 429)
    }

    // Verify the token
    const isValid = await passwordResets(normalizedEmail).verifyToken(String(token))

    if (!isValid) {
      await RateLimiter.recordFailedAttempt(rateLimitKey)
      return response.error('Invalid or expired reset token', 400)
    }

    return response.success('Token is valid')
  },
})
