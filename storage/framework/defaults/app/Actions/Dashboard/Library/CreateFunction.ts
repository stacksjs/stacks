import type { RequestInstance } from '@stacksjs/types'
import { existsSync } from 'node:fs'
import { Action, createFunction as scaffoldFunction } from '@stacksjs/actions'
import { isLocalDeployment } from '@stacksjs/env'
import { userFunctionsPath } from '@stacksjs/path'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { functionSourceRows } from './library-source'

export default new Action({
  name: 'CreateFunction',
  description: 'Creates a new function.',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    if (!isLocalDeployment())
      return response.json({ message: 'Scaffolding source files is only available on local deployments.' }, 403)

    const name = String(request.get('name') || '').trim().toLowerCase()

    if (!name || name.length > 80 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name))
      return response.json({ message: 'Use a lowercase kebab-case function name (up to 80 characters).' }, 422)

    try {
      const destination = userFunctionsPath(`${name}.ts`)
      if (existsSync(destination))
        return response.json({ message: 'A function with that name already exists.' }, 409)

      await scaffoldFunction({ name })

      const created = functionSourceRows().find(fn => fn.name === name)
      if (!created)
        throw new Error(`Scaffolded function ${name} could not be found in resources/functions.`)
      return response.json({ function: created }, 201)
    }
    catch (error) {
      return dashboardOperationalError(error, 'The function could not be created.', 'CreateFunction', 500)
    }
  },
})
