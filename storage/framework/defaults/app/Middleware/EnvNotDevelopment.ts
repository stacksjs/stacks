import { config } from '@stacksjs/config'
import { HttpError } from '@stacksjs/error-handling'
import { Middleware } from '@stacksjs/router'

export default new Middleware({
  name: 'EnvNotDevelopment',
  priority: 1,
  async handle() {
    const currentEnv = (config.app.env ?? '').trim().toLowerCase()

    // Fail closed when environment is unset or development
    if (!currentEnv || currentEnv === 'development' || currentEnv === 'dev') {
      throw new HttpError(
        403,
        'Access denied. This route is not available in development environment.',
      )
    }
  },
})
