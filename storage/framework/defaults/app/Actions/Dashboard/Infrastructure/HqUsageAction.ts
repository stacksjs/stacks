import { Action } from '@stacksjs/actions/runtime'
import { createHqClient } from '@stacksjs/hq/client'
import { dashboardOperationalError } from '../dashboard-response'
import { connectedHqServices, readHqUsage } from './hq-usage'

/** A page waits this long for a hosted service, then says it could not be reached. */
const TIMEOUT_MS = 5000

export default new Action({
  name: 'HqUsageAction',
  description: 'Usage of every connected HQ service against its allowance.',
  method: 'GET',
  apiResponse: true,

  async handle() {
    try {
      const { config, overridesReady } = await import('@stacksjs/config')
      await overridesReady.catch(() => {})
      const services = config.services ?? {}
      const connected = connectedHqServices(services)
      const client = createHqClient({
        services: Object.fromEntries(connected.map(name => [name, services[name]])),
        timeoutMs: TIMEOUT_MS,
      })
      // The read keys stay here: only names, addresses and counts are returned.
      return { services: await readHqUsage(services, client) }
    }
    catch (error) {
      return dashboardOperationalError(error, 'Usage of the connected services could not be loaded.', 'HqUsageAction')
    }
  },
})
