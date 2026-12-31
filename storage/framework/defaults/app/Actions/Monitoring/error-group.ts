import type { RequestInstance } from '@stacksjs/types'
import { response } from '@stacksjs/router'
import { resolveDashboardDriver } from '../Dashboard/dashboard-provider'

/** Group keys are exact. Coercing arrays or trimming text could target another group. */
export function errorGroupKey(request: RequestInstance) {
  const type = request.get<unknown>('type')
  const message = request.get<unknown>('message')
  if (typeof type !== 'string' || !type.trim() || typeof message !== 'string' || !message.trim())
    return response.json({ error: 'Both type and message are required' }, 400)

  return { type, message }
}

export async function writableErrorGroup(request: RequestInstance) {
  const group = errorGroupKey(request)
  if (group instanceof Response)
    return group
  if ((await resolveDashboardDriver('errors')).name !== 'local')
    return response.json({ error: 'Hosted errors are read-only. Manage this issue in BugHQ.' }, 409)

  return group
}
