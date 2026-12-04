import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'

const HIDDEN_USER_FIELDS = new Set([
  'password',
  'two_factor_secret',
  'two_factor_last_used_step',
  'two_factor_recovery_codes',
  'password_version',
  'remember_token',
  'stripe_id',
  'pm_type',
  'pm_last_four',
])

function sanitizeUser(raw: unknown): Record<string, unknown> {
  const plain = raw && typeof (raw as { toJSON?: () => unknown }).toJSON === 'function'
    ? (raw as { toJSON: () => Record<string, unknown> }).toJSON()
    : (raw as Record<string, unknown>)
  const safe: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(plain)) {
    if (!HIDDEN_USER_FIELDS.has(key))
      safe[key] = value
  }
  return safe
}

export default new Action({
  name: 'AuthUserAction',
  description: 'Get the authenticated user',
  method: 'GET',
  async handle(request: RequestInstance) {
    const user = await request.user()
    if (!user)
      return response.unauthorized('Unauthenticated.')

    const result = response.json(sanitizeUser(user))
    result.headers.set('Cache-Control', 'private, no-store')
    return result
  },
})
