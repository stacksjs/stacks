import { config } from '@stacksjs/config'
import { HttpError } from '@stacksjs/error-handling'
import { Middleware } from '@stacksjs/router'

export default new Middleware({
  name: 'EnvStaging',
  priority: 1,
  async handle() {
    const currentEnv = (config.app.env ?? '').trim().toLowerCase()

    // Only allow access in staging environment
    if (currentEnv !== 'staging' && currentEnv !== 'stage') {
      throw new HttpError(
        403,
        'Access denied. This route is only available in staging environment.',
      )
    }
  },
})
