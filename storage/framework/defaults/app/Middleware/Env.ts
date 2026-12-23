import { config } from '@stacksjs/config'
import { HttpError } from '@stacksjs/error-handling'
import { Middleware } from '@stacksjs/router'

export default new Middleware({
  name: 'Env',
  priority: 1,
  async handle() {
    const currentEnv = (config.app.env ?? '').trim().toLowerCase()
    const allowedEnvs = ['local', 'dev', 'development', 'staging', 'stage', 'prod', 'production']

    if (!currentEnv || !allowedEnvs.includes(currentEnv)) {
      throw new HttpError(
        403,
        'Access denied. This route is only available in specific environments.',
      )
    }
  },
})
