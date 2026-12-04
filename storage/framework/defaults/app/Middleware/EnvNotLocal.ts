import { config } from '@stacksjs/config'
import { HttpError } from '@stacksjs/error-handling'
import { Middleware } from '@stacksjs/router'

export default new Middleware({
  name: 'EnvNotLocal',
  priority: 1,
  async handle() {
    const currentEnv = (config.app.env ?? '').trim().toLowerCase()

    // Fail closed when environment is unset or local
    if (!currentEnv || currentEnv === 'local') {
      throw new HttpError(
        403,
        'Access denied. This route is not available in local environment.',
      )
    }
  },
})
